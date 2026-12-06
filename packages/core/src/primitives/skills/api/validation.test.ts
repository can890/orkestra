import { describe, expect, it } from 'vitest';
import {
  generateSkillMd,
  inferSkillGroup,
  isSafeCompanionFilePath,
  isValidSkillName,
  parseFrontmatter,
} from './validation';

describe('parseFrontmatter', () => {
  it('parses single-line quoted values', () => {
    const { frontmatter } = parseFrontmatter(`---
name: "review"
description: "Review code changes"
---

# Review
`);

    expect(frontmatter).toEqual({
      name: 'review',
      description: 'Review code changes',
      license: undefined,
      compatibility: undefined,
      'allowed-tools': undefined,
    });
  });

  it('parses literal block descriptions without exposing the YAML marker', () => {
    const { frontmatter } = parseFrontmatter(`---
name: docs
description: |
  Edit documentation.
  Keep the prose direct.
---

# Docs
`);

    expect(frontmatter.description).toBe('Edit documentation.\nKeep the prose direct.');
  });

  it('parses folded block descriptions as display-friendly text', () => {
    const { frontmatter } = parseFrontmatter(`---
name: docs
description: >
  Edit documentation.
  Keep the prose direct.
---

# Docs
`);

    expect(frontmatter.description).toBe('Edit documentation. Keep the prose direct.');
  });

  it('continues parsing fields after a block scalar', () => {
    const { frontmatter } = parseFrontmatter(`---
name: docs
description: |-
  Edit documentation.
license: MIT
---

# Docs
`);

    expect(frontmatter.description).toBe('Edit documentation.');
    expect(frontmatter.license).toBe('MIT');
  });

  it('parses nested metadata fields such as version, publisher, and category', () => {
    const { frontmatter, body } = parseFrontmatter(`---
name: "gemini-api"
description: "Work with Gemini API"
metadata:
  version: "1.4.2"
  publisher: "Google"
  category: "AI/ML"
---

# Gemini API
`);

    expect(frontmatter.name).toBe('gemini-api');
    expect(frontmatter.metadata).toEqual({
      version: '1.4.2',
      publisher: 'Google',
      category: 'AI/ML',
    });
    expect(body).toContain('# Gemini API');
  });
});

describe('isValidSkillName', () => {
  it('accepts valid lowercase slug names and rejects invalid ones', () => {
    expect(isValidSkillName('gemini-api')).toBe(true);
    expect(isValidSkillName('a')).toBe(true);
    expect(isValidSkillName('skill123')).toBe(true);

    expect(isValidSkillName('')).toBe(false);
    expect(isValidSkillName('UpperCase')).toBe(false);
    expect(isValidSkillName('bad--double')).toBe(false);
    expect(isValidSkillName('../escape')).toBe(false);
  });
});

describe('isSafeCompanionFilePath', () => {
  it('allows safe relative companion paths', () => {
    expect(isSafeCompanionFilePath('references/guide.md')).toBe(true);
    expect(isSafeCompanionFilePath('scripts/setup.sh')).toBe(true);
    expect(isSafeCompanionFilePath('nested\\dir\\data.json')).toBe(true);
  });

  it('rejects SKILL.md, absolute paths, traversal, .git, and null bytes', () => {
    expect(isSafeCompanionFilePath('')).toBe(false);
    expect(isSafeCompanionFilePath('SKILL.md')).toBe(false);
    expect(isSafeCompanionFilePath('/etc/passwd')).toBe(false);
    expect(isSafeCompanionFilePath('\\windows\\system32')).toBe(false);
    expect(isSafeCompanionFilePath('../secret.txt')).toBe(false);
    expect(isSafeCompanionFilePath('references/../secret.txt')).toBe(false);
    expect(isSafeCompanionFilePath('./local.md')).toBe(false);
    expect(isSafeCompanionFilePath('.git/config')).toBe(false);
    expect(isSafeCompanionFilePath('scripts/a\0b.sh')).toBe(false);
  });
});

describe('inferSkillGroup', () => {
  it('infers expected groups from name, category, and repoPath', () => {
    expect(inferSkillGroup('finding-google-skills')).toBe('find');
    expect(inferSkillGroup('gemini-live-api')).toBe('gemini');
    expect(inferSkillGroup('bigquery-ai-ml')).toBe('data');
    expect(inferSkillGroup('sign-in-with-google-web')).toBe('security');
    expect(inferSkillGroup('google-ads-api-quickstart')).toBe('ads');
    expect(inferSkillGroup('terraform-modules')).toBe('devtools');
    expect(inferSkillGroup('cloud-run-basics')).toBe('cloud');
    expect(inferSkillGroup('custom-helper')).toBe('other');
  });
});

describe('generateSkillMd', () => {
  it('generates frontmatter and body that round-trip through parseFrontmatter', () => {
    const md = generateSkillMd('reviewer', 'Review "PR" diffs', 'Focus on correctness.');
    const parsed = parseFrontmatter(md);
    expect(parsed.frontmatter.name).toBe('reviewer');
    expect(parsed.frontmatter.description).toBe('Review "PR" diffs');
    expect(parsed.body.trim()).toBe('Focus on correctness.');
  });
});
