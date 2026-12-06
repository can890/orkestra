import { createHash } from 'node:crypto';
import {
  GOOGLE_FEATURED_20_SLUGS,
  inferSkillGroup,
  isSafeCompanionFilePath,
  type CatalogSkill,
  type SkillCompanionFile,
} from '@orkestra/core/primitives/skills/api';
import bundledGoogleSkills from './bundled-google-skills.json';

export type FetchTextFn = (url: string) => Promise<string>;

export interface GitHubTreeEntry {
  path: string;
  type: string;
  size?: number;
}

export interface ReadmeSkillMetadata {
  displayName?: string;
  category?: string;
}

export const GOOGLE_SKILLS_REPO = 'google/skills';
export const GOOGLE_SKILLS_BRANCH = 'main';
export const GOOGLE_SKILLS_BRAND_COLOR = '#4285F4';
export const GOOGLE_SKILLS_PUBLISHER = 'google';
export const GOOGLE_SKILLS_INDEX_URL = `https://raw.githubusercontent.com/${GOOGLE_SKILLS_REPO}/${GOOGLE_SKILLS_BRANCH}/index.json`;
export const GOOGLE_SKILLS_README_URL = `https://raw.githubusercontent.com/${GOOGLE_SKILLS_REPO}/${GOOGLE_SKILLS_BRANCH}/README.md`;

const REPO_TREE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_COMPANION_FILE_BYTES = 256 * 1024;
const MAX_COMPANION_FILES = 35;
const COMPANION_FETCH_CONCURRENCY = 6;

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.tiff',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.mp4',
  '.mov',
  '.webm',
  '.avi',
  '.mp3',
  '.wav',
  '.ogg',
  '.flac',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.dat',
  '.pyc',
  '.class',
  '.jar',
  '.wasm',
  '.sqlite',
  '.db',
]);

const FEATURED_RANK_MAP = new Map<string, number>(
  GOOGLE_FEATURED_20_SLUGS.map((slug, index) => [slug, index + 1])
);

const repoTreeCache = new Map<string, { expiresAt: number; entries: GitHubTreeEntry[] }>();

export function clearRepoTreeCache(): void {
  repoTreeCache.clear();
}

export function loadBundledGoogleSkills(): CatalogSkill[] {
  const raw = bundledGoogleSkills as { skills?: unknown };
  const rawList = Array.isArray(raw.skills) ? raw.skills : [];
  const skills: CatalogSkill[] = [];

  for (const item of rawList) {
    const normalized = normalizeGoogleSkillEntry(item);
    if (normalized) skills.push(normalized);
  }

  return sortGoogleSkills(skills);
}

export async function fetchGoogleSkillsCatalog(fetchText: FetchTextFn): Promise<CatalogSkill[]> {
  const [indexText, readmeResult] = await Promise.all([
    fetchText(GOOGLE_SKILLS_INDEX_URL),
    fetchText(GOOGLE_SKILLS_README_URL).then(
      (text) => text,
      () => ''
    ),
  ]);

  const readmeMap = readmeResult ? parseGoogleReadmeSkills(readmeResult) : new Map();
  const parsed = JSON.parse(indexText) as unknown;
  const rawEntries = extractIndexSkillEntries(parsed);
  const skills: CatalogSkill[] = [];
  const seen = new Set<string>();

  for (const entry of rawEntries) {
    const skill = buildGoogleSkillFromIndex(entry, readmeMap);
    if (!skill || seen.has(skill.id)) continue;
    seen.add(skill.id);
    skills.push(skill);
  }

  return sortGoogleSkills(skills);
}

export function parseGoogleReadmeSkills(readme: string): Map<string, ReadmeSkillMetadata> {
  const map = new Map<string, ReadmeSkillMetadata>();
  const sectionMatch = readme.match(/<!--\s*BEGIN SKILLS\s*-->([\s\S]*?)<!--\s*END SKILLS\s*-->/i);
  const block = sectionMatch ? sectionMatch[1] : readme;
  const lines = block.split(/\r?\n/);

  let currentCategory: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const headingMatch = line.match(/^#{2,4}\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const heading = cleanMarkdownLabel(headingMatch[1]);
      if (heading && heading.toLowerCase() !== 'skills') {
        currentCategory = heading;
      }
      continue;
    }

    const bulletCategoryMatch = line.match(/^[-*]\s+\*\*(.+?)\*\*\s*$/);
    if (bulletCategoryMatch) {
      const heading = cleanMarkdownLabel(bulletCategoryMatch[1]);
      if (heading && heading.toLowerCase() !== 'skills') {
        currentCategory = heading;
      }
      continue;
    }

    const linkRegex = /\[([^\]]+)\]\(([^)]+)\)/g;
    let match: RegExpExecArray | null;
    const isTableRow = line.startsWith('|');
    const tableCols = isTableRow
      ? line
          .split('|')
          .map((cell) => cell.trim())
          .filter(Boolean)
      : [];

    while ((match = linkRegex.exec(line)) !== null) {
      const rawLabel = match[1];
      const rawTarget = match[2].trim();
      const repoPath = extractSkillRepoPathFromLink(rawTarget);
      if (!repoPath) continue;

      const slug = repoPath.split('/').at(-1);
      if (!slug) continue;

      let displayName = cleanMarkdownLabel(rawLabel);
      if (isTableRow && tableCols.length >= 2 && displayName === slug) {
        const firstCol = cleanMarkdownLabel(tableCols[0]);
        if (firstCol && !firstCol.includes('](') && firstCol !== slug) {
          displayName = firstCol;
        }
      }

      const meta: ReadmeSkillMetadata = {
        ...(displayName ? { displayName } : {}),
        ...(currentCategory ? { category: currentCategory } : {}),
      };
      map.set(slug, meta);
      map.set(repoPath, meta);
    }
  }

  return map;
}

export async function fetchRepoTree(
  repo: string,
  branch: string,
  fetchText: FetchTextFn
): Promise<GitHubTreeEntry[] | null> {
  const normalizedRepo = repo.trim().replace(/^\/+|\/+$/g, '');
  const normalizedBranch = branch.trim() || 'main';
  if (!normalizedRepo) return null;

  const cacheKey = `${normalizedRepo}@${normalizedBranch}`;
  const cached = repoTreeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.entries;
  }

  try {
    const url = `https://api.github.com/repos/${normalizedRepo}/git/trees/${encodeURIComponent(normalizedBranch)}?recursive=1`;
    const body = await fetchText(url);
    const parsed = JSON.parse(body) as { tree?: unknown };
    if (!Array.isArray(parsed.tree)) return null;

    const entries: GitHubTreeEntry[] = [];
    for (const item of parsed.tree) {
      if (!isRecord(item)) continue;
      if (typeof item.path !== 'string' || typeof item.type !== 'string') continue;
      entries.push({
        path: item.path,
        type: item.type,
        size: typeof item.size === 'number' ? item.size : undefined,
      });
    }

    repoTreeCache.set(cacheKey, {
      expiresAt: Date.now() + REPO_TREE_CACHE_TTL_MS,
      entries,
    });
    return entries;
  } catch {
    return null;
  }
}

export async function fetchRepoCompanionFiles(
  repo: string,
  branch: string,
  repoPath: string,
  fetchText: FetchTextFn
): Promise<SkillCompanionFile[]> {
  const normalizedRepo = repo.trim().replace(/^\/+|\/+$/g, '');
  const normalizedBranch = branch.trim() || 'main';
  const normalizedPrefix = normalizeRepoPath(repoPath);
  if (!normalizedRepo) return [];

  const tree = await fetchRepoTree(normalizedRepo, normalizedBranch, fetchText);
  if (!tree) return [];

  const prefixWithSlash = normalizedPrefix ? `${normalizedPrefix}/` : '';
  const candidates: Array<{ fullPath: string; relPath: string }> = [];

  for (const entry of tree) {
    if (entry.type !== 'blob') continue;
    if (typeof entry.size === 'number' && entry.size > MAX_COMPANION_FILE_BYTES) continue;

    let relPath: string;
    if (prefixWithSlash) {
      if (!entry.path.startsWith(prefixWithSlash)) continue;
      relPath = entry.path.slice(prefixWithSlash.length);
    } else {
      relPath = entry.path;
    }

    if (!isSafeCompanionFilePath(relPath)) continue;
    if (isBinaryPath(relPath)) continue;

    candidates.push({ fullPath: entry.path, relPath: relPath.replace(/\\/g, '/') });
  }

  candidates.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const bounded = candidates.slice(0, MAX_COMPANION_FILES);
  if (bounded.length === 0) return [];

  const downloaded = await mapWithConcurrency(
    bounded,
    COMPANION_FETCH_CONCURRENCY,
    async (candidate): Promise<SkillCompanionFile | null> => {
      try {
        const encodedPath = encodeRepoPath(candidate.fullPath);
        const url = `https://raw.githubusercontent.com/${normalizedRepo}/${encodeURIComponent(normalizedBranch)}/${encodedPath}`;
        const content = await fetchText(url);
        if (Buffer.byteLength(content, 'utf8') > MAX_COMPANION_FILE_BYTES) return null;
        if (content.includes('\0')) return null;
        return { path: candidate.relPath, content };
      } catch {
        return null;
      }
    }
  );

  return downloaded
    .filter((file): file is SkillCompanionFile => file !== null)
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function computeContentHash(
  skillMdContent: string,
  files: readonly SkillCompanionFile[] = []
): string {
  const hash = createHash('sha256');
  hash.update(skillMdContent, 'utf8');
  if (files.length > 0) {
    const sorted = [...files].sort((a, b) =>
      a.path.replace(/\\/g, '/').localeCompare(b.path.replace(/\\/g, '/'))
    );
    for (const file of sorted) {
      hash.update('\0', 'utf8');
      hash.update(file.path.replace(/\\/g, '/'), 'utf8');
      hash.update('\0', 'utf8');
      hash.update(file.content, 'utf8');
    }
  }
  return hash.digest('hex');
}

export function sortGoogleSkills(skills: readonly CatalogSkill[]): CatalogSkill[] {
  return [...skills].sort((a, b) => {
    const aFeatured = a.featuredRank ?? Number.POSITIVE_INFINITY;
    const bFeatured = b.featuredRank ?? Number.POSITIVE_INFINITY;
    if (aFeatured !== bFeatured) return aFeatured - bFeatured;
    return a.displayName.localeCompare(b.displayName);
  });
}

export function encodeRepoPath(repoPath: string): string {
  return normalizeRepoPath(repoPath).split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

export function normalizeRepoPath(repoPath: string): string {
  return repoPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+|\/+$/g, '');
}

export function titleCaseSlug(slug: string): string {
  return slug
    .split(/[-_]/g)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const index = cursor++;
        if (index >= items.length) break;
        results[index] = await worker(items[index], index);
      }
    })
  );

  return results;
}

function normalizeGoogleSkillEntry(raw: unknown): CatalogSkill | null {
  if (!isRecord(raw)) return null;
  const id = stringField(raw.id) ?? stringField(raw.name);
  if (!id) return null;

  const repoPath = stringField(raw.repoPath) ?? deriveRepoPathFromUrl(stringField(raw.entrypoint));
  const category = stringField(raw.category);
  const group = isSkillGroup(raw.group) ? raw.group : inferSkillGroup(id, category, repoPath);
  const featuredRank = FEATURED_RANK_MAP.get(id);
  const description = stringField(raw.description) ?? '';
  const displayName = stringField(raw.displayName) ?? titleCaseSlug(id);
  const rawFrontmatter = isRecord(raw.frontmatter) ? raw.frontmatter : undefined;
  const frontmatterName = stringField(rawFrontmatter?.name) ?? id;
  const frontmatterDescription = stringField(rawFrontmatter?.description) ?? description;
  const entrypoint =
    stringField(raw.entrypoint) ??
    (repoPath
      ? `https://raw.githubusercontent.com/${GOOGLE_SKILLS_REPO}/${GOOGLE_SKILLS_BRANCH}/${encodeRepoPath(repoPath)}/SKILL.md`
      : undefined);
  const sourceUrl =
    stringField(raw.sourceUrl) ??
    (repoPath
      ? `https://github.com/${GOOGLE_SKILLS_REPO}/tree/${GOOGLE_SKILLS_BRANCH}/${repoPath}`
      : undefined);

  return {
    id,
    displayName,
    description,
    source: 'google',
    sourceUrl,
    entrypoint,
    repo: stringField(raw.repo) ?? GOOGLE_SKILLS_REPO,
    repoPath,
    category,
    group,
    version: stringField(raw.version),
    publisher: stringField(raw.publisher) ?? GOOGLE_SKILLS_PUBLISHER,
    brandColor: stringField(raw.brandColor) ?? GOOGLE_SKILLS_BRAND_COLOR,
    ...(featuredRank !== undefined ? { featured: true, featuredRank } : {}),
    frontmatter: {
      name: frontmatterName,
      description: frontmatterDescription,
      ...(stringField(rawFrontmatter?.license)
        ? { license: stringField(rawFrontmatter?.license) }
        : {}),
      ...(stringField(rawFrontmatter?.compatibility)
        ? { compatibility: stringField(rawFrontmatter?.compatibility) }
        : {}),
    },
    installed: false,
  };
}

function buildGoogleSkillFromIndex(
  entry: Record<string, unknown>,
  readmeMap: ReadonlyMap<string, ReadmeSkillMetadata>
): CatalogSkill | null {
  const rawRepoPath =
    stringField(entry.repoPath) ??
    stringField(entry.path) ??
    deriveRepoPathFromUrl(stringField(entry.entrypoint));
  const repoPath = rawRepoPath
    ? normalizeRepoPath(rawRepoPath).replace(/\/SKILL\.md$/i, '')
    : undefined;
  const id =
    stringField(entry.name) ??
    stringField(entry.id) ??
    stringField(entry.slug) ??
    repoPath?.split('/').at(-1);
  if (!id) return null;

  const readmeMeta = (repoPath ? readmeMap.get(repoPath) : undefined) ?? readmeMap.get(id);
  const category = readmeMeta?.category ?? stringField(entry.category);
  const displayName =
    readmeMeta?.displayName ??
    stringField(entry.displayName) ??
    stringField(entry.title) ??
    titleCaseSlug(id);
  const description = stringField(entry.description) ?? id.replace(/-/g, ' ');
  const metadata = isRecord(entry.metadata) ? entry.metadata : undefined;
  const version = stringField(entry.version) ?? stringField(metadata?.version);
  const publisher =
    stringField(entry.publisher) ?? stringField(metadata?.publisher) ?? GOOGLE_SKILLS_PUBLISHER;

  const rawEntrypoint = stringField(entry.entrypoint);
  const entrypoint = normalizeEntrypointUrl(
    rawEntrypoint,
    GOOGLE_SKILLS_REPO,
    GOOGLE_SKILLS_BRANCH,
    repoPath
  );
  const sourceUrl =
    stringField(entry.sourceUrl) ??
    stringField(entry.url) ??
    (repoPath
      ? `https://github.com/${GOOGLE_SKILLS_REPO}/tree/${GOOGLE_SKILLS_BRANCH}/${repoPath}`
      : `https://github.com/${GOOGLE_SKILLS_REPO}`);

  const featuredRank = FEATURED_RANK_MAP.get(id);
  const group = inferSkillGroup(id, category, repoPath);

  return {
    id,
    displayName,
    description,
    source: 'google',
    sourceUrl,
    entrypoint,
    repo: GOOGLE_SKILLS_REPO,
    repoPath,
    category,
    group,
    ...(version ? { version } : {}),
    publisher,
    brandColor: GOOGLE_SKILLS_BRAND_COLOR,
    ...(featuredRank !== undefined ? { featured: true, featuredRank } : {}),
    frontmatter: {
      name: id,
      description,
    },
    installed: false,
  };
}

export function extractIndexSkillEntries(parsed: unknown): Record<string, unknown>[] {
  if (Array.isArray(parsed)) {
    return parsed.filter(isRecord);
  }
  if (!isRecord(parsed)) return [];
  if (Array.isArray(parsed.skills)) {
    return parsed.skills.filter(isRecord);
  }
  if (isRecord(parsed.skills)) {
    return Object.entries(parsed.skills).flatMap(([key, value]) => {
      if (!isRecord(value)) return [];
      return [{ name: key, ...value }];
    });
  }
  return [];
}

export function normalizeEntrypointUrl(
  rawEntrypoint: string | undefined,
  repo: string,
  branch: string,
  repoPath: string | undefined
): string | undefined {
  if (rawEntrypoint) {
    if (/^https?:\/\//i.test(rawEntrypoint)) return rawEntrypoint;
    const rel = normalizeRepoPath(rawEntrypoint);
    if (rel) {
      const withFile = rel.endsWith('/SKILL.md') || rel === 'SKILL.md' ? rel : `${rel}/SKILL.md`;
      return `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${encodeRepoPath(withFile)}`;
    }
  }
  if (repoPath) {
    return `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${encodeRepoPath(repoPath)}/SKILL.md`;
  }
  return undefined;
}

export function deriveRepoPathFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const rawMatch = url.match(/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/(.+)/i);
  if (rawMatch) {
    return normalizeRepoPath(decodeURIComponent(rawMatch[1])).replace(/\/SKILL\.md$/i, '');
  }
  const treeMatch = url.match(/github\.com\/[^/]+\/[^/]+\/(?:tree|blob)\/[^/]+\/(.+)/i);
  if (treeMatch) {
    return normalizeRepoPath(decodeURIComponent(treeMatch[1])).replace(/\/SKILL\.md$/i, '');
  }
  if (!/^https?:\/\//i.test(url)) {
    return normalizeRepoPath(url).replace(/\/SKILL\.md$/i, '');
  }
  return undefined;
}

function extractSkillRepoPathFromLink(target: string): string | null {
  const cleaned = target.split('#')[0].split('?')[0].trim();
  if (!cleaned) return null;

  if (/^https?:\/\//i.test(cleaned)) {
    const match = cleaned.match(/github\.com\/google\/skills\/(?:tree|blob)\/[^/]+\/(skills\/.+)/i);
    if (!match) return null;
    return normalizeRepoPath(decodeURIComponent(match[1])).replace(/\/SKILL\.md$/i, '');
  }

  const normalized = normalizeRepoPath(cleaned).replace(/\/SKILL\.md$/i, '');
  if (!normalized.startsWith('skills/')) return null;
  if (normalized.split('/').length < 2) return null;
  return normalized;
}

function cleanMarkdownLabel(label: string): string {
  return label
    .replace(/`+/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .trim();
}

function isBinaryPath(relPath: string): boolean {
  const dotIndex = relPath.lastIndexOf('.');
  if (dotIndex === -1) return false;
  return BINARY_EXTENSIONS.has(relPath.slice(dotIndex).toLowerCase());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isSkillGroup(value: unknown): value is NonNullable<CatalogSkill['group']> {
  return (
    value === 'find' ||
    value === 'gemini' ||
    value === 'cloud' ||
    value === 'data' ||
    value === 'security' ||
    value === 'ads' ||
    value === 'devtools' ||
    value === 'other'
  );
}
