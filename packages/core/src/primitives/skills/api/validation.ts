import type { SkillFrontmatter, SkillGroup } from './types';

type BlockScalarStyle = 'literal' | 'folded';

export function isValidSkillName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]?$/.test(name) && !name.includes('--');
}

export function isSafeCompanionFilePath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0') || relPath.startsWith('/') || relPath.startsWith('\\')) {
    return false;
  }
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized === 'SKILL.md') return false;
  const segments = normalized.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg === '.git')) {
    return false;
  }
  return true;
}

export function inferSkillGroup(
  name: string,
  category?: string,
  repoPath?: string
): SkillGroup {
  const n = name.toLowerCase();
  const c = (category ?? '').toLowerCase();
  const p = (repoPath ?? '').toLowerCase();

  if (
    n.includes('finding-google-skills') ||
    n.includes('retrieving-developer-knowledge') ||
    n.includes('skill-registry')
  ) {
    return 'find';
  }
  if (
    n.includes('gemini') ||
    n.includes('genkit') ||
    n.includes('litert') ||
    n.includes('agent-platform') ||
    n.includes('build-deploy-agents') ||
    c.includes('ai/ml')
  ) {
    return 'gemini';
  }
  if (
    n.includes('bigquery') ||
    n.includes('alloydb') ||
    n.includes('spanner') ||
    n.includes('bigtable') ||
    n.includes('cloud-sql') ||
    n.includes('airflow') ||
    n.includes('datalineage') ||
    n.includes('dbt') ||
    n.includes('analytics') ||
    n.includes('firestore') ||
    c.includes('databases')
  ) {
    return 'data';
  }
  if (
    n.includes('iam') ||
    n.includes('secops') ||
    n.includes('scc') ||
    n.includes('armor') ||
    n.includes('assured') ||
    n.includes('sign-in-with-google') ||
    n.includes('dpop') ||
    n.includes('iap') ||
    n.includes('security') ||
    c.includes('security') ||
    p.startsWith('skills/identity/')
  ) {
    return 'security';
  }
  if (
    p.startsWith('skills/ads/') ||
    c.includes('advertising') ||
    n.includes('ads') ||
    n.includes('ima-') ||
    n.includes('publisher-tag')
  ) {
    return 'ads';
  }
  if (
    n.includes('gcloud') ||
    n.includes('cicd') ||
    n.includes('terraform') ||
    n.includes('cloud-build') ||
    n.includes('gerrit') ||
    n.includes('operator') ||
    n.includes('release-radar') ||
    n.includes('device-platform') ||
    n.includes('migrate-to-rust') ||
    c.includes('developer tools')
  ) {
    return 'devtools';
  }
  if (
    p.startsWith('skills/cloud/') ||
    n.includes('cloud') ||
    n.includes('gke') ||
    n.includes('firebase') ||
    n.includes('compute') ||
    n.includes('filestore') ||
    c.includes('cloud') ||
    c.includes('infrastructure') ||
    c.includes('hosting') ||
    c.includes('management') ||
    c.includes('well-architected') ||
    c.includes('multi-product') ||
    c.includes('application')
  ) {
    return 'cloud';
  }
  return 'other';
}

export function parseFrontmatter(content: string): {
  frontmatter: SkillFrontmatter;
  body: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return {
      frontmatter: { name: '', description: '' },
      body: content,
    };
  }

  const yamlBlock = match[1];
  const body = match[2];
  const frontmatter: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  const lines = yamlBlock.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = countIndent(line);
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();

    if (indent === 0 && key === 'metadata' && value === '') {
      // Parse nested metadata key/value entries
      for (let j = i + 1; j < lines.length; j++) {
        const subLine = lines[j];
        if (!subLine.trim() || subLine.trim().startsWith('#')) {
          i = j;
          continue;
        }
        const subIndent = countIndent(subLine);
        if (subIndent <= indent) break;
        const subColon = subLine.indexOf(':');
        if (subColon !== -1) {
          const subKey = subLine.slice(0, subColon).trim();
          let subVal = subLine.slice(subColon + 1).trim();
          const subBlock = getBlockScalarStyle(subVal);
          if (subBlock) {
            const parsedSub = parseBlockScalar(lines, j, subBlock);
            subVal = parsedSub.value;
            j = parsedSub.nextIndex;
          } else {
            subVal = unquoteYamlValue(subVal);
          }
          if (subKey) metadata[subKey] = subVal;
        }
        i = j;
      }
      continue;
    }

    if (indent > 0) continue;

    const blockScalarStyle = getBlockScalarStyle(value);
    if (blockScalarStyle) {
      const { value: blockValue, nextIndex } = parseBlockScalar(lines, i, blockScalarStyle);
      value = blockValue;
      i = nextIndex;
    } else {
      value = unquoteYamlValue(value);
    }
    if (key) frontmatter[key] = value;
  }

  return {
    frontmatter: {
      name: frontmatter.name || '',
      description: frontmatter.description || '',
      license: frontmatter.license,
      compatibility: frontmatter.compatibility,
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      'allowed-tools': frontmatter['allowed-tools'],
    },
    body,
  };
}

export function generateSkillMd(name: string, description: string, body?: string): string {
  const escapedName = escapeYamlDoubleQuoted(name);
  const escapedDesc = escapeYamlDoubleQuoted(description);
  const defaultBody = `# ${name}\n\n${description}\n`;
  const content = body && body.trim() ? body.trim() : defaultBody;
  return `---
name: "${escapedName}"
description: "${escapedDesc}"
---

${content}
`;
}

function getBlockScalarStyle(value: string): BlockScalarStyle | null {
  if (/^\|[+-]?$/.test(value)) return 'literal';
  if (/^>[+-]?$/.test(value)) return 'folded';
  return null;
}

function parseBlockScalar(
  lines: string[],
  headerIndex: number,
  style: BlockScalarStyle
): { value: string; nextIndex: number } {
  const headerIndent = countIndent(lines[headerIndex]);
  const blockLines: string[] = [];
  let nextIndex = headerIndex;

  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() && countIndent(line) <= headerIndent) break;
    blockLines.push(line);
    nextIndex = i;
  }

  const contentIndent = Math.min(
    ...blockLines.filter((line) => line.trim()).map((line) => countIndent(line))
  );
  const normalizedLines = blockLines.map((line) =>
    Number.isFinite(contentIndent) ? line.slice(contentIndent) : ''
  );

  if (style === 'folded') {
    return {
      value: normalizedLines.join(' ').replace(/\s+/g, ' ').trim(),
      nextIndex,
    };
  }
  return { value: normalizedLines.join('\n').trim(), nextIndex };
}

function countIndent(line: string): number {
  return line.match(/^\s*/)?.[0].length ?? 0;
}

function unquoteYamlValue(value: string): string {
  const wasDoubleQuoted = value.startsWith('"') && value.endsWith('"');
  const wasSingleQuoted = value.startsWith("'") && value.endsWith("'");
  if (wasDoubleQuoted) return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  if (wasSingleQuoted) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

function escapeYamlDoubleQuoted(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
