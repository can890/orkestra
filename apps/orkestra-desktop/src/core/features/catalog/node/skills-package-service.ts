import {
  ADDITIONAL_GOOGLE_SKILL_REPOS,
  GOOGLE_FEATURED_20_SLUGS,
  inferSkillGroup,
  isValidSkillName,
  parseFrontmatter,
  type CatalogSkill,
  type SkillInstallPayload,
  type SkillPackageInspectResult,
  type SkillSource,
  type SkillUpdateCheckItem,
} from '@orkestra/core/primitives/skills/api';
import {
  computeContentHash,
  deriveRepoPathFromUrl,
  encodeRepoPath,
  extractIndexSkillEntries,
  fetchGoogleSkillsCatalog,
  fetchRepoCompanionFiles,
  fetchRepoTree,
  GOOGLE_SKILLS_BRAND_COLOR,
  GOOGLE_SKILLS_REPO,
  mapWithConcurrency,
  normalizeEntrypointUrl,
  normalizeRepoPath,
  titleCaseSlug,
  type FetchTextFn,
} from './google-skills-source';

export interface ParsedPackageSource {
  raw: string;
  repo: string;
  owner: string;
  repoName: string;
  branch: string;
  subpath?: string;
  branchExplicit: boolean;
}

const MAX_INSPECT_SKILLS = 60;
const INSPECT_FETCH_CONCURRENCY = 8;
const RESOLVE_FETCH_CONCURRENCY = 4;
const UPDATE_CHECK_CONCURRENCY = 6;

const FEATURED_RANK_MAP = new Map<string, number>(
  GOOGLE_FEATURED_20_SLUGS.map((slug, index) => [slug, index + 1])
);

const ADDITIONAL_GOOGLE_REPO_MAP = new Map(
  ADDITIONAL_GOOGLE_SKILL_REPOS.map((item) => [item.repo.toLowerCase(), item])
);

const MARKETPLACE_PATHS = [
  '.claude-plugin/marketplace.json',
  '.agents/plugins/marketplace.json',
] as const;

export function parsePackageSource(input: string): ParsedPackageSource {
  const raw = input.trim();
  if (!raw) {
    throw new Error('Skill package source cannot be empty');
  }

  let cleaned = raw.replace(/\.git$/i, '').replace(/\/+$/g, '');

  if (/^https?:\/\//i.test(cleaned) || /^github\.com\//i.test(cleaned)) {
    const withProtocol = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(withProtocol);
    } catch {
      throw new Error(`Invalid GitHub package URL: "${input}"`);
    }

    const hostname = parsedUrl.hostname.toLowerCase();
    if (hostname !== 'github.com' && hostname !== 'www.github.com') {
      throw new Error(`Unsupported package host "${parsedUrl.hostname}". Expected github.com`);
    }

    const segments = parsedUrl.pathname
      .split('/')
      .filter(Boolean)
      .map((seg) => decodeURIComponent(seg));

    if (segments.length < 2) {
      throw new Error(`Invalid GitHub repository URL: "${input}"`);
    }

    const owner = segments[0];
    const repoName = segments[1].replace(/\.git$/i, '');
    assertValidRepoSegment(owner, input);
    assertValidRepoSegment(repoName, input);

    let branch = 'main';
    let branchExplicit = false;
    let subpath: string | undefined;

    if (segments.length >= 4 && (segments[2] === 'tree' || segments[2] === 'blob')) {
      branch = segments[3];
      branchExplicit = true;
      const rest = segments
        .slice(4)
        .join('/')
        .replace(/\/SKILL\.md$/i, '');
      if (rest) subpath = normalizeAndValidateSubpath(rest, input);
    } else if (segments.length > 2) {
      const rest = segments
        .slice(2)
        .join('/')
        .replace(/\/SKILL\.md$/i, '');
      if (rest) subpath = normalizeAndValidateSubpath(rest, input);
    }

    assertValidBranch(branch, input);

    return {
      raw,
      repo: `${owner}/${repoName}`,
      owner,
      repoName,
      branch,
      ...(subpath ? { subpath } : {}),
      branchExplicit,
    };
  }

  // Shorthand syntax: owner/repo, owner/repo@branch, owner/repo#branch, owner/repo/subpath
  let branch = 'main';
  let branchExplicit = false;
  const branchSplit = cleaned.match(/^([^@#]+)[@#]([^/]+)$/);
  if (branchSplit) {
    cleaned = branchSplit[1];
    branch = branchSplit[2];
    branchExplicit = true;
  }

  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length < 2) {
    throw new Error(`Invalid skill package source "${input}". Use "owner/repo" or a GitHub URL.`);
  }

  const owner = parts[0];
  const repoName = parts[1].replace(/\.git$/i, '');
  assertValidRepoSegment(owner, input);
  assertValidRepoSegment(repoName, input);

  let subpath: string | undefined;
  if (parts.length >= 4 && (parts[2] === 'tree' || parts[2] === 'blob')) {
    branch = parts[3];
    branchExplicit = true;
    const rest = parts
      .slice(4)
      .join('/')
      .replace(/\/SKILL\.md$/i, '');
    if (rest) subpath = normalizeAndValidateSubpath(rest, input);
  } else if (parts.length > 2) {
    const rest = parts
      .slice(2)
      .join('/')
      .replace(/\/SKILL\.md$/i, '');
    if (rest) subpath = normalizeAndValidateSubpath(rest, input);
  }

  assertValidBranch(branch, input);

  return {
    raw,
    repo: `${owner}/${repoName}`,
    owner,
    repoName,
    branch,
    ...(subpath ? { subpath } : {}),
    branchExplicit,
  };
}

export async function inspectSkillPackage(
  source: string,
  fetchText: FetchTextFn
): Promise<SkillPackageInspectResult> {
  const parsed = parsePackageSource(source);

  // Special-case google/skills root so README categories & featured rankings are enriched.
  if (
    parsed.repo.toLowerCase() === GOOGLE_SKILLS_REPO &&
    !parsed.subpath &&
    parsed.branch === 'main'
  ) {
    const [googleResult, hasPluginMarketplace] = await Promise.all([
      fetchGoogleSkillsCatalog(fetchText).then(
        (skills) => ({ ok: true as const, skills }),
        () => ({ ok: false as const, skills: [] as CatalogSkill[] })
      ),
      probePluginMarketplace(parsed.repo, parsed.branch, fetchText),
    ]);

    if (googleResult.ok && googleResult.skills.length > 0) {
      return {
        source: parsed.raw,
        repo: parsed.repo,
        branch: parsed.branch,
        hasIndexJson: true,
        hasPluginMarketplace,
        skills: googleResult.skills,
      };
    }
  }

  // 1. Try index.json first.
  const indexUrls = parsed.subpath
    ? [
        `https://raw.githubusercontent.com/${parsed.repo}/${encodeURIComponent(parsed.branch)}/${encodeRepoPath(parsed.subpath)}/index.json`,
        `https://raw.githubusercontent.com/${parsed.repo}/${encodeURIComponent(parsed.branch)}/index.json`,
      ]
    : [
        `https://raw.githubusercontent.com/${parsed.repo}/${encodeURIComponent(parsed.branch)}/index.json`,
      ];

  for (const indexUrl of indexUrls) {
    try {
      const indexText = await fetchText(indexUrl);
      const indexSkills = parseGenericIndexSkills(
        JSON.parse(indexText) as unknown,
        parsed.repo,
        parsed.branch,
        parsed.subpath
      );
      if (indexSkills.length > 0) {
        const hasPluginMarketplace = await probePluginMarketplace(
          parsed.repo,
          parsed.branch,
          fetchText
        );
        return {
          source: parsed.raw,
          repo: parsed.repo,
          branch: parsed.branch,
          hasIndexJson: true,
          hasPluginMarketplace,
          skills: indexSkills,
        };
      }
    } catch {
      // Fall through to next candidate or GitHub tree discovery.
    }
  }

  // 2. Fallback: GitHub recursive tree scan for **/SKILL.md.
  let resolvedBranch = parsed.branch;
  let tree = await fetchRepoTree(parsed.repo, resolvedBranch, fetchText);
  if (!tree && !parsed.branchExplicit && resolvedBranch === 'main') {
    const masterTree = await fetchRepoTree(parsed.repo, 'master', fetchText);
    if (masterTree) {
      resolvedBranch = 'master';
      tree = masterTree;
    }
  }

  if (!tree) {
    throw new Error(`Could not inspect repository "${parsed.repo}" on branch "${parsed.branch}"`);
  }

  const hasPluginMarketplace = tree.some(
    (entry) =>
      entry.type === 'blob' &&
      MARKETPLACE_PATHS.some((marketplacePath) => entry.path === marketplacePath)
  );

  const skillMdEntries = tree
    .filter((entry) => {
      if (entry.type !== 'blob') return false;
      if (entry.path !== 'SKILL.md' && !entry.path.endsWith('/SKILL.md')) return false;
      if (parsed.subpath) {
        const prefix = `${parsed.subpath}/`;
        if (entry.path !== `${parsed.subpath}/SKILL.md` && !entry.path.startsWith(prefix)) {
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, MAX_INSPECT_SKILLS);

  const repoMeta = resolveRepoMetadata(parsed.repo);

  const inspectedSkills = await mapWithConcurrency(
    skillMdEntries,
    INSPECT_FETCH_CONCURRENCY,
    async (entry): Promise<CatalogSkill | null> => {
      const repoPath = entry.path === 'SKILL.md' ? '' : entry.path.slice(0, -'/SKILL.md'.length);
      const entrypoint = `https://raw.githubusercontent.com/${parsed.repo}/${encodeURIComponent(resolvedBranch)}/${encodeRepoPath(entry.path)}`;
      try {
        const content = await fetchText(entrypoint);
        const { frontmatter } = parseFrontmatter(content);
        const fallbackSlug = repoPath
          ? (repoPath.split('/').at(-1) ?? parsed.repoName)
          : parsed.repoName;
        const normalizedSlug = normalizeSkillSlug(frontmatter.name || fallbackSlug);
        const id = normalizedSlug || fallbackSlug;
        const category = frontmatter.metadata?.category ?? repoMeta.category;
        const group = inferSkillGroup(id, category, repoPath);
        const displayName =
          frontmatter.metadata?.displayName ?? frontmatter.metadata?.title ?? titleCaseSlug(id);
        const description = frontmatter.description || id.replace(/-/g, ' ');
        const version = frontmatter.metadata?.version;
        const publisher = frontmatter.metadata?.publisher ?? repoMeta.publisher;
        const sourceUrl = repoPath
          ? `https://github.com/${parsed.repo}/tree/${resolvedBranch}/${repoPath}`
          : `https://github.com/${parsed.repo}`;
        const featuredRank =
          parsed.repo.toLowerCase() === GOOGLE_SKILLS_REPO ? FEATURED_RANK_MAP.get(id) : undefined;

        return {
          id,
          displayName,
          description,
          source: repoMeta.source,
          sourceUrl,
          sourceRef: parsed.repo,
          catalogSkillId: id,
          ...(repoMeta.source === 'skillssh' && repoPath ? { skillShPath: repoPath } : {}),
          entrypoint,
          repo: parsed.repo,
          repoPath: repoPath || undefined,
          category,
          group,
          ...(version ? { version } : {}),
          publisher,
          brandColor: repoMeta.brandColor,
          ...(featuredRank !== undefined ? { featured: true, featuredRank } : {}),
          skillMdContent: content,
          contentHash: computeContentHash(content),
          frontmatter: {
            ...frontmatter,
            name: frontmatter.name || id,
            description,
          },
          installed: false,
        };
      } catch {
        return null;
      }
    }
  );

  const seen = new Set<string>();
  const skills = inspectedSkills.filter((skill): skill is CatalogSkill => {
    if (!skill || seen.has(skill.id)) return false;
    seen.add(skill.id);
    return true;
  });

  return {
    source: parsed.raw,
    repo: parsed.repo,
    branch: resolvedBranch,
    hasIndexJson: false,
    hasPluginMarketplace,
    skills,
  };
}

export async function resolvePackageSkills(
  source: string,
  skillNames: readonly string[],
  fetchText: FetchTextFn
): Promise<SkillInstallPayload[]> {
  const inspected = await inspectSkillPackage(source, fetchText);
  const requested = new Set(skillNames.map((name) => name.trim()).filter(Boolean));
  const requestedLower = new Set([...requested].map((name) => name.toLowerCase()));

  const selected =
    requested.size === 0
      ? inspected.skills
      : inspected.skills.filter(
          (skill) =>
            requested.has(skill.id) ||
            (skill.installId ? requested.has(skill.installId) : false) ||
            requested.has(skill.frontmatter.name) ||
            requestedLower.has(skill.id.toLowerCase()) ||
            requestedLower.has(skill.frontmatter.name.toLowerCase())
        );

  if (selected.length === 0) return [];

  const payloads = await mapWithConcurrency(
    selected,
    RESOLVE_FETCH_CONCURRENCY,
    async (skill): Promise<SkillInstallPayload | null> => {
      const entrypoint =
        skill.entrypoint ??
        (skill.repoPath
          ? `https://raw.githubusercontent.com/${inspected.repo}/${encodeURIComponent(inspected.branch)}/${encodeRepoPath(skill.repoPath)}/SKILL.md`
          : `https://raw.githubusercontent.com/${inspected.repo}/${encodeURIComponent(inspected.branch)}/SKILL.md`);

      const skillMdContent = skill.skillMdContent ?? (await fetchText(entrypoint));
      const { frontmatter } = parseFrontmatter(skillMdContent);
      const files =
        skill.repoPath !== undefined
          ? await fetchRepoCompanionFiles(
              inspected.repo,
              inspected.branch,
              skill.repoPath,
              fetchText
            )
          : [];

      const category = skill.category ?? frontmatter.metadata?.category;
      const group = skill.group ?? inferSkillGroup(skill.id, category, skill.repoPath);
      const version = frontmatter.metadata?.version ?? skill.version;
      const publisher = frontmatter.metadata?.publisher ?? skill.publisher;
      const contentHash = computeContentHash(skillMdContent, files);

      return {
        id: skill.id,
        installId: skill.installId ?? skill.id,
        skillMdContent,
        source: skill.source,
        sourceRef: skill.sourceRef ?? inspected.repo,
        catalogSkillId: skill.catalogSkillId ?? skill.id,
        skillShPath: skill.skillShPath,
        iconUrl: skill.iconUrl,
        repo: skill.repo ?? inspected.repo,
        repoPath: skill.repoPath,
        category,
        group,
        ...(version ? { version } : {}),
        ...(publisher ? { publisher } : {}),
        entrypoint,
        contentHash,
        ...(files.length > 0 ? { files } : {}),
      };
    }
  );

  return payloads.filter((item): item is SkillInstallPayload => item !== null);
}

export async function checkSkillUpdates(
  installed: readonly CatalogSkill[],
  fetchText: FetchTextFn
): Promise<SkillUpdateCheckItem[]> {
  return mapWithConcurrency(
    installed,
    UPDATE_CHECK_CONCURRENCY,
    async (skill): Promise<SkillUpdateCheckItem> => {
      const installId = skill.installId ?? skill.id;
      const currentVersion =
        skill.installedVersion ?? skill.version ?? skill.frontmatter?.metadata?.version;
      const currentHash =
        skill.contentHash ??
        (skill.skillMdContent ? computeContentHash(skill.skillMdContent) : undefined);

      const upstream = resolveUpstreamSkillLocation(skill);
      if (!upstream) {
        return {
          skillId: skill.id,
          installId,
          repo: skill.repo ?? skill.sourceRef,
          ...(currentVersion ? { currentVersion } : {}),
          ...(currentHash ? { currentHash } : {}),
          status: 'unknown',
        };
      }

      let upstreamSkillMd: string | null = null;
      let sawNotFound = false;

      for (const candidateUrl of upstream.skillMdUrls) {
        try {
          upstreamSkillMd = await fetchText(candidateUrl);
          break;
        } catch (error) {
          if (isNotFoundError(error)) {
            sawNotFound = true;
            continue;
          }
          return {
            skillId: skill.id,
            installId,
            repo: upstream.repo,
            ...(currentVersion ? { currentVersion } : {}),
            ...(currentHash ? { currentHash } : {}),
            status: 'unknown',
          };
        }
      }

      if (upstreamSkillMd === null) {
        return {
          skillId: skill.id,
          installId,
          repo: upstream.repo,
          ...(currentVersion ? { currentVersion } : {}),
          ...(currentHash ? { currentHash } : {}),
          status: sawNotFound ? 'removed-upstream' : 'unknown',
        };
      }

      const { frontmatter } = parseFrontmatter(upstreamSkillMd);
      const latestVersion = frontmatter.metadata?.version;
      const latestSkillMdHash = computeContentHash(upstreamSkillMd);

      let latestHash = latestSkillMdHash;
      let effectiveCurrentHash = currentHash;

      const installedSkillMdOnlyHash = skill.skillMdContent
        ? computeContentHash(skill.skillMdContent)
        : undefined;
      const hasCompanionFiles =
        (skill.companionFilePaths?.length ?? 0) > 0 ||
        Boolean(
          currentHash && installedSkillMdOnlyHash && currentHash !== installedSkillMdOnlyHash
        );

      if (hasCompanionFiles && upstream.repo && upstream.repoPath) {
        const companionFiles = await fetchRepoCompanionFiles(
          upstream.repo,
          upstream.branch,
          upstream.repoPath,
          fetchText
        );
        if (companionFiles.length > 0) {
          latestHash = computeContentHash(upstreamSkillMd, companionFiles);
        } else if (installedSkillMdOnlyHash) {
          // Tree API unavailable or rate-limited; compare SKILL.md hashes directly to avoid false positives.
          effectiveCurrentHash = installedSkillMdOnlyHash;
        }
      }

      let status: SkillUpdateCheckItem['status'] = 'unknown';
      if (currentVersion && latestVersion && currentVersion !== latestVersion) {
        status = 'update-available';
      } else if (effectiveCurrentHash && latestHash) {
        status = effectiveCurrentHash === latestHash ? 'up-to-date' : 'update-available';
      } else if (currentVersion && latestVersion && currentVersion === latestVersion) {
        status = 'up-to-date';
      }

      return {
        skillId: skill.id,
        installId,
        repo: upstream.repo,
        ...(currentVersion ? { currentVersion } : {}),
        ...(latestVersion ? { latestVersion } : {}),
        ...(currentHash ? { currentHash } : {}),
        latestHash,
        status,
      };
    }
  );
}

export function searchGoogleSkills(query: string, skills: readonly CatalogSkill[]): CatalogSkill[] {
  const googleSkills = skills.filter((skill) => skill.source === 'google');
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return [...googleSkills].sort((a, b) => {
      const aRank = a.featuredRank ?? Number.POSITIVE_INFINITY;
      const bRank = b.featuredRank ?? Number.POSITIVE_INFINITY;
      if (aRank !== bRank) return aRank - bRank;
      return a.displayName.localeCompare(b.displayName);
    });
  }

  const tokens = trimmed.split(/[\s,/_-]+/).filter(Boolean);
  const scored: Array<{ skill: CatalogSkill; score: number }> = [];

  for (const skill of googleSkills) {
    const score = scoreGoogleSkillMatch(skill, trimmed, tokens);
    if (score > 0) {
      scored.push({ skill, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aRank = a.skill.featuredRank ?? Number.POSITIVE_INFINITY;
    const bRank = b.skill.featuredRank ?? Number.POSITIVE_INFINITY;
    if (aRank !== bRank) return aRank - bRank;
    return a.skill.displayName.localeCompare(b.skill.displayName);
  });

  return scored.map((entry) => entry.skill);
}

function scoreGoogleSkillMatch(
  skill: CatalogSkill,
  normalizedQuery: string,
  tokens: readonly string[]
): number {
  const id = skill.id.toLowerCase();
  const displayName = skill.displayName.toLowerCase();
  const category = (skill.category ?? '').toLowerCase();
  const group = (skill.group ?? '').toLowerCase();
  const description = skill.description.toLowerCase();
  const repoPath = (skill.repoPath ?? '').toLowerCase();

  let score = 0;

  if (id === normalizedQuery) score += 100;
  else if (id.startsWith(normalizedQuery)) score += 70;
  else if (id.includes(normalizedQuery)) score += 55;

  if (displayName === normalizedQuery) score += 90;
  else if (displayName.startsWith(normalizedQuery)) score += 60;
  else if (displayName.includes(normalizedQuery)) score += 50;

  if (category === normalizedQuery) score += 45;
  else if (category.includes(normalizedQuery)) score += 35;

  if (group === normalizedQuery) score += 30;
  if (description.includes(normalizedQuery)) score += 25;

  const idSegments = id.split(/[-_]+/);
  const displayWords = displayName.split(/\s+/);
  let matchedTokens = 0;

  for (const token of tokens) {
    let tokenMatched = false;

    if (idSegments.includes(token)) {
      score += 28;
      tokenMatched = true;
    } else if (id.includes(token)) {
      score += 18;
      tokenMatched = true;
    }

    if (displayWords.includes(token)) {
      score += 24;
      tokenMatched = true;
    } else if (displayName.includes(token)) {
      score += 15;
      tokenMatched = true;
    }

    if (category.includes(token) || group.includes(token)) {
      score += 16;
      tokenMatched = true;
    }

    if (repoPath.includes(token)) {
      score += 10;
      tokenMatched = true;
    }

    if (description.includes(token)) {
      score += 8;
      tokenMatched = true;
    }

    if (tokenMatched) matchedTokens += 1;
  }

  if (tokens.length > 1 && matchedTokens === tokens.length) {
    score += 25;
  }

  if (score > 0 && skill.featured) {
    score += (21 - (skill.featuredRank ?? 20)) * 0.5;
  }

  return score;
}

function parseGenericIndexSkills(
  parsed: unknown,
  repo: string,
  branch: string,
  subpath?: string
): CatalogSkill[] {
  const entries = extractIndexSkillEntries(parsed);
  const repoMeta = resolveRepoMetadata(repo);
  const skills: CatalogSkill[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const rawRepoPath =
      stringField(entry.repoPath) ??
      stringField(entry.path) ??
      deriveRepoPathFromUrl(stringField(entry.entrypoint));
    const repoPath = rawRepoPath
      ? normalizeRepoPath(rawRepoPath).replace(/\/SKILL\.md$/i, '')
      : undefined;

    if (subpath && repoPath && repoPath !== subpath && !repoPath.startsWith(`${subpath}/`)) {
      continue;
    }

    const id =
      stringField(entry.name) ??
      stringField(entry.id) ??
      stringField(entry.slug) ??
      repoPath?.split('/').at(-1);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const metadata = isRecord(entry.metadata) ? entry.metadata : undefined;
    const category =
      stringField(entry.category) ?? stringField(metadata?.category) ?? repoMeta.category;
    const group = inferSkillGroup(id, category, repoPath);
    const displayName =
      stringField(entry.displayName) ?? stringField(entry.title) ?? titleCaseSlug(id);
    const description = stringField(entry.description) ?? id.replace(/-/g, ' ');
    const version = stringField(entry.version) ?? stringField(metadata?.version);
    const publisher =
      stringField(entry.publisher) ?? stringField(metadata?.publisher) ?? repoMeta.publisher;
    const entrypoint = normalizeEntrypointUrl(
      stringField(entry.entrypoint),
      repo,
      branch,
      repoPath
    );
    const sourceUrl =
      stringField(entry.sourceUrl) ??
      stringField(entry.url) ??
      (repoPath
        ? `https://github.com/${repo}/tree/${branch}/${repoPath}`
        : `https://github.com/${repo}`);
    const featuredRank =
      repo.toLowerCase() === GOOGLE_SKILLS_REPO ? FEATURED_RANK_MAP.get(id) : undefined;

    skills.push({
      id,
      displayName,
      description,
      source: repoMeta.source,
      sourceUrl,
      sourceRef: repo,
      catalogSkillId: id,
      ...(repoMeta.source === 'skillssh' && repoPath ? { skillShPath: repoPath } : {}),
      entrypoint,
      repo,
      repoPath,
      category,
      group,
      ...(version ? { version } : {}),
      publisher,
      brandColor: repoMeta.brandColor,
      ...(featuredRank !== undefined ? { featured: true, featuredRank } : {}),
      frontmatter: {
        name: id,
        description,
      },
      installed: false,
    });
  }

  return skills;
}

async function probePluginMarketplace(
  repo: string,
  branch: string,
  fetchText: FetchTextFn
): Promise<boolean> {
  const checks = await Promise.all(
    MARKETPLACE_PATHS.map((marketplacePath) =>
      fetchText(
        `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${marketplacePath}`
      ).then(
        (text) => text.trim().length > 0,
        () => false
      )
    )
  );
  return checks.some(Boolean);
}

interface UpstreamSkillLocation {
  repo?: string;
  branch: string;
  repoPath?: string;
  skillMdUrls: string[];
}

export function resolveUpstreamSkillLocation(skill: CatalogSkill): UpstreamSkillLocation | null {
  if (skill.entrypoint && /^https?:\/\//i.test(skill.entrypoint)) {
    const parsedRaw = parseRawGitHubSkillUrl(skill.entrypoint);
    return {
      repo: skill.repo ?? parsedRaw?.repo ?? skill.sourceRef,
      branch: parsedRaw?.branch ?? 'main',
      repoPath: skill.repoPath ?? parsedRaw?.repoPath,
      skillMdUrls: [skill.entrypoint],
    };
  }

  if (skill.repo && skill.repoPath) {
    const cleanPath = normalizeRepoPath(skill.repoPath);
    return {
      repo: skill.repo,
      branch: 'main',
      repoPath: cleanPath,
      skillMdUrls: [
        `https://raw.githubusercontent.com/${skill.repo}/main/${encodeRepoPath(cleanPath)}/SKILL.md`,
      ],
    };
  }

  if (skill.sourceUrl) {
    const treeMatch = skill.sourceUrl.match(/github\.com\/([^/]+\/[^/]+)\/tree\/([^/]+)\/(.+)/i);
    if (treeMatch) {
      const repo = treeMatch[1];
      const branch = treeMatch[2];
      const repoPath = normalizeRepoPath(decodeURIComponent(treeMatch[3]));
      return {
        repo,
        branch,
        repoPath,
        skillMdUrls: [
          `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${encodeRepoPath(repoPath)}/SKILL.md`,
        ],
      };
    }
  }

  if (skill.source === 'skillssh' && skill.sourceRef && skill.skillShPath) {
    const cleanPath = normalizeRepoPath(skill.skillShPath);
    const candidates = [
      `https://raw.githubusercontent.com/${skill.sourceRef}/HEAD/${encodeRepoPath(cleanPath)}/SKILL.md`,
    ];
    if (!cleanPath.startsWith('skills/')) {
      candidates.push(
        `https://raw.githubusercontent.com/${skill.sourceRef}/HEAD/skills/${encodeRepoPath(cleanPath)}/SKILL.md`
      );
    }
    return {
      repo: skill.sourceRef,
      branch: 'HEAD',
      repoPath: cleanPath,
      skillMdUrls: candidates,
    };
  }

  return null;
}

function parseRawGitHubSkillUrl(
  url: string
): { repo: string; branch: string; repoPath: string } | null {
  const match = url.match(/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/([^/]+)\/(.+)/i);
  if (!match) return null;
  return {
    repo: match[1],
    branch: decodeURIComponent(match[2]),
    repoPath: normalizeRepoPath(decodeURIComponent(match[3])).replace(/\/SKILL\.md$/i, ''),
  };
}

function resolveRepoMetadata(repo: string): {
  source: SkillSource;
  brandColor: string;
  publisher: string;
  category?: string;
} {
  const lower = repo.toLowerCase();
  const [owner] = repo.split('/');
  const additional = ADDITIONAL_GOOGLE_REPO_MAP.get(lower);

  if (lower === GOOGLE_SKILLS_REPO || owner.toLowerCase() === 'google' || additional) {
    return {
      source: 'google',
      brandColor: GOOGLE_SKILLS_BRAND_COLOR,
      publisher: owner.toLowerCase() === 'google' ? 'google' : owner,
      category: additional?.category,
    };
  }

  if (owner.toLowerCase() === 'openai') {
    return { source: 'openai', brandColor: '#10a37f', publisher: 'openai' };
  }

  if (owner.toLowerCase() === 'anthropics') {
    return { source: 'anthropic', brandColor: '#d4a574', publisher: 'anthropic' };
  }

  return { source: 'skillssh', brandColor: '#000000', publisher: owner };
}

function normalizeSkillSlug(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return isValidSkillName(cleaned) ? cleaned : '';
}

function assertValidRepoSegment(segment: string, original: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(segment) || segment === '.' || segment === '..') {
    throw new Error(`Invalid repository segment "${segment}" in "${original}"`);
  }
}

function assertValidBranch(branch: string, original: string): void {
  if (!branch || branch.includes('..') || /[\s\\~^:?*[\]\0]/.test(branch)) {
    throw new Error(`Invalid branch "${branch}" in "${original}"`);
  }
}

function normalizeAndValidateSubpath(subpath: string, original: string): string {
  const normalized = normalizeRepoPath(subpath);
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((seg) => seg === '.' || seg === '..' || seg.includes('\0'))) {
    throw new Error(`Unsafe subpath "${subpath}" in "${original}"`);
  }
  return segments.join('/');
}

function isNotFoundError(error: unknown): boolean {
  if (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    (error as { statusCode?: unknown }).statusCode === 404
  ) {
    return true;
  }
  if (error instanceof Error && /\bHTTP\s+404\b|\b404\b/i.test(error.message)) {
    return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
