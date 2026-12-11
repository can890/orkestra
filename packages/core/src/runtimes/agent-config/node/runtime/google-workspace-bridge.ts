import { randomBytes } from 'node:crypto';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const googleWorkspaceBridgeSource = String.raw`
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join, delimiter } from 'node:path';
import { homedir } from 'node:os';

const sessionPath = process.argv[2];
const config = JSON.parse(readFileSync(sessionPath, 'utf8'));
const client = config.google_workspace;
if (!client || !/^[a-zA-Z0-9._+%-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(client.email)) {
  throw new Error('Google hesabı doğrulanamadı.');
}

const baseDir = dirname(sessionPath);
const cachePath = join(baseDir, 'tools-cache.json');
const serverName = config.server_name || 'google_' + client.tool;
const childArgs = ['workspace-mcp==2.0.0', '--transport', 'stdio', '--tools', client.tool];
const credentialsDir = join(baseDir, 'google-credentials');
const hubGoogleEnv = {
  PATH: [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter),
  GOOGLE_OAUTH_CLIENT_ID: config.client_id,
  GOOGLE_OAUTH_CLIENT_SECRET: client.client_secret,
  USER_GOOGLE_EMAIL: client.email,
  WORKSPACE_MCP_CREDENTIALS_DIR: credentialsDir,
  GOOGLE_MCP_CREDENTIALS_DIR: credentialsDir,
};
const childEnv = {
  ...process.env,
  ...hubGoogleEnv,
  PATH: [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? ''].join(delimiter),
};
delete childEnv.ELECTRON_RUN_AS_NODE;

const IDLE_UNLOAD_MS = Number(process.env.ORKESTRA_GOOGLE_BRIDGE_IDLE_MS) || 2 * 60 * 1000;
const WARM_CACHE_UNLOAD_MS = Math.min(
  IDLE_UNLOAD_MS,
  Math.max(20, Number(process.env.ORKESTRA_GOOGLE_BRIDGE_WARM_IDLE_MS) || 5000)
);
const HANDSHAKE_TIMEOUT_MS = 120 * 1000;
const CALL_TIMEOUT_MS = 15 * 60 * 1000;

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function readCache() {
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (parsed && Array.isArray(parsed.tools)) return parsed;
  } catch {
    /* ignore */
  }
  return null;
}

function writeCache(data) {
  try {
    const temp = cachePath + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    writeFileSync(temp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, cachePath);
  } catch {
    /* ignore */
  }
}

let hubEndpoint = null;
let hubResolvePromise = null;

function resolveOrkestraStateDir() {
  const explicit = typeof process.env.ORKESTRA_STATE_DIR === 'string' ? process.env.ORKESTRA_STATE_DIR.trim() : '';
  if (explicit) return explicit;
  const xdgStateHome = typeof process.env.XDG_STATE_HOME === 'string' ? process.env.XDG_STATE_HOME.trim() : '';
  if (xdgStateHome) return join(xdgStateHome, 'orkestra');
  return join(homedir(), '.local', 'state', 'orkestra');
}

async function resolveHubEndpoint() {
  if (process.env.ORKESTRA_INSIDE_LAZY_HUB === '1') return null;
  if (hubEndpoint) return hubEndpoint;
  if (hubResolvePromise) return hubResolvePromise;
  hubResolvePromise = (async () => {
    const hubFile =
      (typeof process.env.ORKESTRA_LAZY_MCP_HUB_FILE === 'string' && process.env.ORKESTRA_LAZY_MCP_HUB_FILE.trim()) ||
      join(resolveOrkestraStateDir(), 'lazy-mcp-hub.json');
    try {
      const info = JSON.parse(readFileSync(hubFile, 'utf8'));
      if (
        !info ||
        typeof info.url !== 'string' ||
        !info.url.startsWith('http://127.0.0.1:') ||
        typeof info.token !== 'string' ||
        typeof info.pid !== 'number'
      ) {
        return null;
      }
      try {
        process.kill(info.pid, 0);
      } catch (err) {
        if (err && err.code !== 'EPERM') return null;
      }
      const res = await fetch(info.url.replace(/\/+$/, '') + '/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + info.token,
        },
        body: JSON.stringify({
          name: serverName,
          command: 'uvx',
          args: childArgs,
          env: hubGoogleEnv,
        }),
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (!data || typeof data.url !== 'string') return null;
      hubEndpoint = { url: data.url, headers: data.headers || {} };
      return hubEndpoint;
    } catch {
      return null;
    }
  })().finally(() => {
    hubResolvePromise = null;
  });
  return hubResolvePromise;
}

async function forwardToHub(message) {
  const endpoint = await resolveHubEndpoint();
  if (!endpoint) return null;
  try {
    const res = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...endpoint.headers,
      },
      body: JSON.stringify(message),
    });
    if (res.status === 202) return { accepted: true };
    if (!res.ok) {
      hubEndpoint = null;
      return null;
    }
    return { response: await res.json() };
  } catch {
    hubEndpoint = null;
    return null;
  }
}

let childState = null;
let childStarting = null;
let inFlight = 0;
let usedForCall = false;
let idleTimer = null;

function clearIdle() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function killProcessTree(proc, signal) {
  if (process.platform !== 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {}
  }
  try { proc.kill(signal); } catch {}
}

function killChild(reason) {
  clearIdle();
  const current = childState;
  childState = null;
  usedForCall = false;
  if (!current || current.closed) return;
  current.closed = true;
  for (const item of current.pending.values()) {
    clearTimeout(item.timer);
    item.reject(reason);
  }
  current.pending.clear();
  try { current.proc.stdin.end(); } catch {}
  killProcessTree(current.proc, 'SIGTERM');
  const t = setTimeout(() => {
    killProcessTree(current.proc, 'SIGKILL');
  }, 2000);
  t.unref();
}

function scheduleIdle() {
  clearIdle();
  if (inFlight > 0 || !childState || childState.closed) return;
  const delayMs = usedForCall ? IDLE_UNLOAD_MS : WARM_CACHE_UNLOAD_MS;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (inFlight === 0) killChild(new Error('Idle Google Workspace bridge unloaded.'));
  }, delayMs);
  idleTimer.unref();
}

function sendChildRpc(state, method, params, timeoutMs) {
  if (state.closed) return Promise.reject(new Error('Google Workspace process is closed.'));
  const id = ++state.nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      reject(new Error('Google Workspace request timed out.'));
    }, timeoutMs);
    timer.unref();
    state.pending.set(id, { resolve, reject, timer });
    try {
      state.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
    } catch (error) {
      clearTimeout(timer);
      state.pending.delete(id);
      reject(error);
    }
  });
}

async function ensureChild() {
  clearIdle();
  if (childState && !childState.closed) return childState;
  if (childStarting) return childStarting;
  childStarting = (async () => {
    const proc = spawn('uvx', childArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const state = { proc, pending: new Map(), nextId: 0, buffer: '', closed: false };
    // Google bağlayıcısının çıktısı kullanıcıya veya uygulama günlüklerine hesap bilgisi sızdırmaz.
    proc.stderr.resume();
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      state.buffer += chunk;
      let idx;
      while ((idx = state.buffer.indexOf('\n')) >= 0) {
        const line = state.buffer.slice(0, idx).trim();
        state.buffer = state.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (typeof msg.id !== 'number') continue;
        const wait = state.pending.get(msg.id);
        if (!wait) continue;
        state.pending.delete(msg.id);
        clearTimeout(wait.timer);
        wait.resolve(msg);
      }
    });
    const finish = (err) => {
      if (state.closed) return;
      state.closed = true;
      if (childState === state) {
        childState = null;
        usedForCall = false;
      } else if (!childState && inFlight === 0) {
        usedForCall = false;
      }
      for (const item of state.pending.values()) {
        clearTimeout(item.timer);
        item.reject(err);
      }
      state.pending.clear();
    };
    proc.once('error', () => {
      process.stderr.write('Google araçları başlatılamadı. Bu makinede uv kurulmalı.\n');
      finish(new Error('Google araçları başlatılamadı. Bu makinede uv kurulmalı.'));
    });
    proc.once('exit', (code) => {
      finish(new Error('Google Workspace süreci kapandı (kod: ' + String(code ?? 1) + ').'));
    });

    const initMsg = await sendChildRpc(
      state,
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'orkestra-google-bridge', version: '1.0.0' },
      },
      HANDSHAKE_TIMEOUT_MS
    );
    if (initMsg.error) throw new Error(initMsg.error.message || 'Initialize failed');
    try {
      state.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    } catch {}
    const listMsg = await sendChildRpc(state, 'tools/list', {}, HANDSHAKE_TIMEOUT_MS);
    const tools = Array.isArray(listMsg?.result?.tools) ? listMsg.result.tools : [];
    const initRes = initMsg.result || {};
    writeCache({
      ...(initRes.serverInfo ? { serverInfo: initRes.serverInfo } : {}),
      ...(typeof initRes.instructions === 'string' && initRes.instructions
        ? { instructions: initRes.instructions }
        : {}),
      tools,
      updatedAt: Date.now(),
    });
    childState = state;
    scheduleIdle();
    return state;
  })().finally(() => {
    childStarting = null;
  });
  return childStarting;
}

async function handleMessage(message) {
  if (!message || typeof message !== 'object') return;
  if (message.id === undefined || message.id === null) {
    if (message.method === 'notifications/cancelled' && childState && !childState.closed) {
      try { childState.proc.stdin.write(JSON.stringify(message) + '\n'); } catch {}
    }
    return;
  }

  const forwarded = await forwardToHub(message);
  if (forwarded) {
    if (forwarded.response) send(forwarded.response);
    return;
  }

  const id = message.id;
  const method = message.method;
  const params = message.params && typeof message.params === 'object' ? message.params : {};

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  try {
    if (method === 'initialize') {
      let cache = readCache();
      if (!cache) {
        await ensureChild();
        cache = readCache();
      }
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion:
            typeof params.protocolVersion === 'string' && params.protocolVersion
              ? params.protocolVersion
              : '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: cache?.serverInfo?.name || serverName,
            version: cache?.serverInfo?.version || '1.0.0',
          },
          ...(cache?.instructions ? { instructions: cache.instructions } : {}),
        },
      });
      return;
    }

    if (method === 'tools/list') {
      let cache = readCache();
      if (!cache) {
        await ensureChild();
        cache = readCache();
      }
      send({ jsonrpc: '2.0', id, result: { tools: cache?.tools || [] } });
      return;
    }

    clearIdle();
    usedForCall = true;
    inFlight += 1;
    try {
      const state = await ensureChild();
      usedForCall = true;
      const reply = await sendChildRpc(state, method, params, CALL_TIMEOUT_MS);
      if (reply.error) {
        send({ jsonrpc: '2.0', id, error: reply.error });
      } else {
        send({ jsonrpc: '2.0', id, result: reply.result ?? {} });
      }
    } finally {
      inFlight = Math.max(0, inFlight - 1);
      scheduleIdle();
    }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (method === 'tools/call') {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } });
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: text } });
    }
  }
}

let inputBuffer = '';
let pending = 0;
let stdinEnded = false;

function exitWhenIdle() {
  if (!stdinEnded || pending > 0) return;
  killChild(new Error('Bridge stdin closed.'));
  process.stdout.write('', () => process.exit(0));
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  inputBuffer += chunk;
  let index;
  while ((index = inputBuffer.indexOf('\n')) >= 0) {
    const line = inputBuffer.slice(0, index).trim();
    inputBuffer = inputBuffer.slice(index + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    pending += 1;
    void handleMessage(message).finally(() => {
      pending -= 1;
      exitWhenIdle();
    });
  }
});
process.stdin.on('end', () => {
  stdinEnded = true;
  exitWhenIdle();
});
process.once('SIGTERM', () => {
  killChild(new Error('SIGTERM'));
  process.exit(0);
});
process.once('SIGINT', () => {
  killChild(new Error('SIGINT'));
  process.exit(0);
});
`;

/**
 * Kurulu Google Workspace bağlantılarının (`~/.local/share/orkestra/connections/google_*`)
 * eski `bridge.mjs` dosyalarını güvenle yeni uyuyan/önbellekli sürüme yükseltir.
 * Güncellenen köprü sayısını döndürür; gizli kimlik bilgisi dosyalarını okumaz.
 */
export async function refreshInstalledGoogleWorkspaceBridges(home: string): Promise<number> {
  const root = join(home, '.local', 'share', 'orkestra', 'connections');
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let updated = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('google_')) continue;
    const bridgePath = join(root, entry.name, 'bridge.mjs');
    const existing = await readFile(bridgePath, 'utf8').catch(() => null);
    if (existing === null || existing === googleWorkspaceBridgeSource) continue;
    const temp = `${bridgePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(temp, googleWorkspaceBridgeSource, { encoding: 'utf8', mode: 0o600 });
    await rename(temp, bridgePath);
    updated += 1;
  }
  return updated;
}
