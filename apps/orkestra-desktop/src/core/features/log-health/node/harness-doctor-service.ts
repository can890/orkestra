import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statfsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import type {
  HarnessDoctorCheck,
  HarnessDoctorReport,
} from '../api/harness-doctor';

const execFileAsync = promisify(execFile);

const TOKENS_PER_MCP_SERVER = 1_450;
const CHARS_PER_TOKEN = 3.8;
const HIGH_MCP_TOKEN_THRESHOLD = 15_000;
const LARGE_RULE_FILE_BYTES = 16 * 1024;
const LOW_DISK_GIB_THRESHOLD = 5;

const AGENT_PROBES: ReadonlyArray<{ id: string; label: string; binary: string; versionArgs: string[] }> = [
  { id: 'claude', label: 'Claude Code', binary: 'claude', versionArgs: ['--version'] },
  { id: 'codex', label: 'Codex CLI', binary: 'codex', versionArgs: ['--version'] },
  { id: 'antigravity', label: 'Antigravity (agy)', binary: 'agy', versionArgs: ['--version'] },
  { id: 'kimi', label: 'Kimi CLI', binary: 'kimi', versionArgs: ['--version'] },
];

export interface HarnessDoctorDeps {
  homeDirectory?: string;
  env?: NodeJS.ProcessEnv;
  hooksState?: () => {
    status: string;
    paused: boolean;
    hookCount: number;
    guardCount: number;
    postEditCount: number;
  };
  probeBinaryVersion?: (binary: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string | null>;
  freeDiskBytes?: (dirPath: string) => number | null;
}

function findExecutableOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  homeDir: string = homedir()
): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return existsSync(trimmed) ? trimmed : null;
  }
  const pathEnv = env.PATH ?? process.env.PATH ?? '';
  const extraDirs = ['/usr/local/bin', '/opt/homebrew/bin', join(homeDir, '.local', 'bin')];
  const dirs = [...pathEnv.split(delimiter).filter(Boolean), ...extraDirs];
  for (const dir of dirs) {
    const full = join(dir, trimmed);
    if (existsSync(full)) return full;
  }
  return null;
}

async function defaultProbeVersion(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  homeDir: string = homedir()
): Promise<string | null> {
  const resolved = findExecutableOnPath(binary, env, homeDir);
  if (!resolved) return null;
  try {
    const { stdout, stderr } = await execFileAsync(resolved, args, {
      timeout: 3_000,
      env,
      maxBuffer: 64 * 1024,
    });
    const firstLine = (stdout || stderr).trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
    return firstLine || 'kurulu';
  } catch {
    return 'kurulu (sürüm okunamadı)';
  }
}

interface DiscoveredMcpEntry {
  source: string;
  name: string;
  command?: string;
  url?: string;
  disabled?: boolean;
}

/**
 * Bilinen ajan MCP yapılandırmalarından yalnızca sunucu adlarını ve komut/URL yapısını okur.
 * Hiçbir gizli ortam değişkeni, anahtar veya belirteç okunmaz/raporlanmaz.
 */
function discoverMcpServers(homeDir: string): DiscoveredMcpEntry[] {
  const results: DiscoveredMcpEntry[] = [];
  const jsonSources: Array<{ label: string; path: string; key: string }> = [
    { label: 'Claude', path: join(homeDir, '.claude.json'), key: 'mcpServers' },
    { label: 'Antigravity', path: join(homeDir, '.gemini', 'config', 'mcp_config.json'), key: 'mcpServers' },
  ];

  for (const source of jsonSources) {
    if (!existsSync(source.path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(source.path, 'utf8')) as Record<string, unknown>;
      const map = parsed[source.key];
      if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
      for (const [name, rawEntry] of Object.entries(map as Record<string, unknown>)) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const entry = rawEntry as Record<string, unknown>;
        results.push({
          source: source.label,
          name,
          command: typeof entry.command === 'string' ? entry.command : undefined,
          url:
            typeof entry.url === 'string'
              ? entry.url
              : typeof entry.serverUrl === 'string'
                ? entry.serverUrl
                : undefined,
          disabled: entry.disabled === true,
        });
      }
    } catch {
      results.push({
        source: source.label,
        name: `${source.label} JSON okunamadı`,
        command: undefined,
      });
    }
  }

  // Codex config.toml içinde `[mcp_servers.<ad>]` başlıklarını sonraki bölüme kadar hafifçe tara.
  const codexToml = join(homeDir, '.codex', 'config.toml');
  if (existsSync(codexToml)) {
    try {
      const text = readFileSync(codexToml, 'utf8');
      const sectionRe = /^\[mcp_servers\.([A-Za-z0-9_.-]+)\]\s*$/gm;
      const matches: Array<{ name: string; start: number }> = [];
      let match: RegExpExecArray | null;
      while ((match = sectionRe.exec(text)) !== null) {
        matches.push({ name: match[1]!, start: match.index + match[0].length });
      }
      for (const item of matches) {
        const tail = text.slice(item.start);
        const nextSectionIdx = tail.search(/^\s*\[/m);
        const body = nextSectionIdx >= 0 ? tail.slice(0, nextSectionIdx) : tail;
        const cmdMatch = /^\s*command\s*=\s*"([^"]+)"/m.exec(body);
        const urlMatch = /^\s*url\s*=\s*"([^"]+)"/m.exec(body);
        const disabled =
          /^\s*enabled\s*=\s*false\b/m.test(body) || /^\s*disabled\s*=\s*true\b/m.test(body);
        results.push({
          source: 'Codex',
          name: item.name,
          command: cmdMatch?.[1],
          url: urlMatch?.[1],
          disabled,
        });
      }
    } catch {
      // Okunamıyorsa sessizce geç.
    }
  }

  return results;
}

function defaultFreeDiskBytes(dirPath: string): number | null {
  try {
    const stats = statfsSync(dirPath);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

/**
 * Kurulu ajan CLI'ları, MCP sunucuları, kural/yetenek boyutu, kanca bütünlüğü ve disk alanını
 * hızlıca denetleyip tek bir Türkçe sağlık raporu üretir.
 */
export async function runHarnessDoctor(deps: HarnessDoctorDeps = {}): Promise<HarnessDoctorReport> {
  const homeDir = deps.homeDirectory ?? homedir();
  const env = deps.env ?? process.env;
  const probeVersion =
    deps.probeBinaryVersion ?? ((binary, args, probeEnv) => defaultProbeVersion(binary, args, probeEnv, homeDir));
  const freeDiskBytes = deps.freeDiskBytes ?? defaultFreeDiskBytes;

  const checks: HarnessDoctorCheck[] = [];

  // 1. Ajan CLI'ları
  const agentResults = await Promise.all(
    AGENT_PROBES.map(async (probe) => ({
      probe,
      version: await probeVersion(probe.binary, probe.versionArgs, env),
    }))
  );
  for (const { probe, version } of agentResults) {
    checks.push({
      id: `agent:${probe.id}`,
      category: 'agents',
      title: probe.label,
      status: version ? 'ok' : 'warn',
      summary: version ? `Hazır (${version})` : `PATH üzerinde '${probe.binary}' bulunamadı`,
      suggestion: version ? undefined : `${probe.label} kullanıyorsanız CLI kurulumunu doğrulayın.`,
    });
  }

  // 2. MCP sunucuları & tahmini bağlam maliyeti
  const mcpEntries = discoverMcpServers(homeDir);
  const activeMcps = mcpEntries.filter((entry) => !entry.disabled);
  const uniqueNames = new Set(activeMcps.map((entry) => entry.name));
  const estimatedMcpTokens = uniqueNames.size * TOKENS_PER_MCP_SERVER;
  const brokenMcps: string[] = [];

  for (const entry of activeMcps) {
    const cmd = entry.command?.trim();
    // Göreceli yollar çalışma klasörüne göre çözümlenir; global PATH taramasında hatalı sayma.
    if (!cmd || cmd.startsWith('./') || cmd.startsWith('../')) continue;
    if (!findExecutableOnPath(cmd, env, homeDir)) {
      brokenMcps.push(`${entry.source}/${entry.name} (${cmd})`);
    }
  }

  if (brokenMcps.length > 0) {
    checks.push({
      id: 'mcp:broken-binaries',
      category: 'mcp',
      title: 'Eksik MCP komutları',
      status: 'error',
      summary: `${brokenMcps.length} MCP sunucusunun komutu PATH üzerinde bulunamadı`,
      detail: brokenMcps.slice(0, 8).join(', '),
      suggestion: 'Kırık MCP sunucularını devre dışı bırakın veya eksik paketi kurun.',
    });
  }

  checks.push({
    id: 'mcp:footprint',
    category: 'mcp',
    title: 'MCP bağlam maliyeti',
    status: estimatedMcpTokens >= HIGH_MCP_TOKEN_THRESHOLD ? 'warn' : 'ok',
    summary: `${uniqueNames.size} aktif MCP sunucusu (~${Math.round(estimatedMcpTokens / 1000)}K token)`,
    suggestion:
      estimatedMcpTokens >= HIGH_MCP_TOKEN_THRESHOLD
        ? 'Çok sayıda MCP şeması her sohbette bağlam yer; sık kullanılmayanları kapatın.'
        : undefined,
  });

  // 3. Kural ve yetenek şişkinliği
  const ruleFiles = [
    { label: 'Claude global kuralları', path: join(homeDir, '.claude', 'CLAUDE.md') },
    { label: 'Antigravity/Gemini kuralları', path: join(homeDir, '.gemini', 'GEMINI.md') },
    { label: 'Codex kuralları', path: join(homeDir, '.codex', 'AGENTS.md') },
  ];
  let totalRuleBytes = 0;
  const largeRules: string[] = [];
  for (const item of ruleFiles) {
    if (!existsSync(item.path)) continue;
    try {
      const size = statSync(item.path).size;
      totalRuleBytes += size;
      if (size > LARGE_RULE_FILE_BYTES) {
        largeRules.push(`${item.label} (${Math.round(size / 1024)} KB)`);
      }
    } catch {
      // ignore
    }
  }
  const skillsDir = join(homeDir, '.agents', 'skills');
  let skillCount = 0;
  if (existsSync(skillsDir)) {
    try {
      skillCount = readdirSync(skillsDir).filter((name) => !name.startsWith('.')).length;
    } catch {
      // ignore
    }
  }
  const estimatedRulesTokens = Math.round(totalRuleBytes / CHARS_PER_TOKEN) + skillCount * 90;
  checks.push({
    id: 'rules:size',
    category: 'rules',
    title: 'Kural dosyaları ve yetenekler',
    status: largeRules.length > 0 ? 'warn' : 'ok',
    summary: `${Math.round(totalRuleBytes / 1024)} KB kural, ${skillCount} yetenek (~${Math.max(1, Math.round(estimatedRulesTokens / 1000))}K token)`,
    detail: largeRules.length > 0 ? `Büyük dosyalar: ${largeRules.join(', ')}` : undefined,
    suggestion:
      largeRules.length > 0
        ? 'Çok uzun kural dosyalarını sadeleştirerek bağlam penceresinde yer açabilirsiniz.'
        : undefined,
  });

  // 4. Kanca bütünlüğü
  if (deps.hooksState) {
    const hs = deps.hooksState();
    const isBroken = hs.status !== 'ok';
    checks.push({
      id: 'hooks:integrity',
      category: 'hooks',
      title: 'Kanca ve güvenlik freni durumu',
      status: isBroken ? 'error' : hs.paused ? 'warn' : 'ok',
      summary: isBroken
        ? `Kanca dosyası doğrulanamadı (${hs.status})`
        : hs.paused
          ? 'Tüm kancalar duraklatılmış'
          : `${hs.guardCount} güvenlik freni, ${hs.postEditCount} otomatik kontrol, ${hs.hookCount} gözlem kancası`,
      suggestion: isBroken
        ? 'Ayarlar → Kancalar ekranından yapılandırmayı yeniden kaydedin.'
        : undefined,
    });
  }

  // 5. Disk alanı
  const freeBytes = freeDiskBytes(homeDir);
  if (freeBytes !== null) {
    const freeGiB = freeBytes / (1024 * 1024 * 1024);
    checks.push({
      id: 'system:disk',
      category: 'system',
      title: 'Boş disk alanı',
      status: freeGiB < 2 ? 'error' : freeGiB < LOW_DISK_GIB_THRESHOLD ? 'warn' : 'ok',
      summary: `${freeGiB.toFixed(1)} GiB boş alan`,
      suggestion:
        freeGiB < LOW_DISK_GIB_THRESHOLD
          ? 'Derleme ve worktree işlemlerinin takılmaması için Ayarlar → Depolama ekranından temizlik yapın.'
          : undefined,
    });
  }

  const summary = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    error: checks.filter((c) => c.status === 'error').length,
  };

  return {
    scannedAt: Date.now(),
    summary,
    estimatedMcpTokens,
    estimatedRulesTokens,
    checks,
  };
}
