import {
  inferSkillGroup,
  isValidSkillName,
  type SkillActivityTrigger,
  type SkillGroup,
} from '@orkestra/core/primitives/skills/api';
import type { ContractClient } from '@orkestra/wire/rpc';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { skillsContract, skillsDomain } from '../contract';

export type SkillsClient = ContractClient<typeof skillsContract>;

export function getSkillsApiClient(): Promise<SkillsClient> {
  return domainClient<SkillsClient>(skillsDomain, skillsContract);
}

export interface DetectedSkillActivity {
  skillId: string;
  skillName: string;
  group: SkillGroup;
  trigger: SkillActivityTrigger;
  category?: string;
}

const GOOGLE_RAW_SKILL_MD_RE =
  /raw\.githubusercontent\.com\/google\/skills\/(?:refs\/heads\/)?main\/((?:[^\s"'?#]+\/)?([a-z0-9][a-z0-9-]*)\/SKILL\.md)(?:\b|[?#]|$)/i;

const GENERIC_SKILL_MD_RE =
  /(?:^|\/)(skills\/(?:[^/\s"'?#]+\/)*?([a-z0-9][a-z0-9-]*)\/SKILL\.md)(?:\b|[?#]|$)/i;

const AGENT_SKILLS_DIR_RE = /(?:^|\/)\.agentskills\/([a-z0-9][a-z0-9-]*)(?:\/|$|\s|["'?#])/i;

const DIRECT_SKILL_MD_RE = /(?:^|\/)([a-z0-9][a-z0-9-]*)\/SKILL\.md(?:\b|[?#]|$)/i;

const HOME_DEVELOPERS_MCP_RE = /(?:^|[^a-z0-9])home[-_]?developers(?:$|[^a-z0-9])/i;
const HEALTH_DEVELOPERS_MCP_RE = /(?:^|[^a-z0-9])health[-_]?developers(?:$|[^a-z0-9])/i;
const DEVELOPER_KNOWLEDGE_MCP_RE =
  /(?:^|[^a-z0-9])(answer_query|search_documents|get_documents|developer[-_]knowledge)(?:$|[^a-z0-9])/i;

/**
 * Browser-safe heuristic for detecting skill reads and Google MCP invocations
 * from live ACP tool call metadata.
 */
export function detectSkillActivityFromTool(
  toolName: string,
  detail?: string
): DetectedSkillActivity | null {
  const normalizedDetail = (detail ?? '').replace(/\\/g, '/');
  const normalizedTool = toolName.replace(/\\/g, '/');

  for (const candidate of [normalizedDetail, normalizedTool]) {
    if (!candidate) continue;

    const rawGoogleMatch = candidate.match(GOOGLE_RAW_SKILL_MD_RE);
    if (rawGoogleMatch) {
      const repoPath = rawGoogleMatch[1];
      const slug = rawGoogleMatch[2]?.toLowerCase();
      if (slug && isValidSkillName(slug)) {
        return {
          skillId: slug,
          skillName: slug,
          group: inferSkillGroup(slug, undefined, repoPath),
          trigger: 'read_skill',
        };
      }
    }

    const skillMdMatch = candidate.match(GENERIC_SKILL_MD_RE);
    if (skillMdMatch) {
      const repoPath = skillMdMatch[1];
      const slug = skillMdMatch[2]?.toLowerCase();
      if (slug && isValidSkillName(slug)) {
        return {
          skillId: slug,
          skillName: slug,
          group: inferSkillGroup(slug, undefined, repoPath),
          trigger: 'read_skill',
        };
      }
    }

    const agentSkillsMatch = candidate.match(AGENT_SKILLS_DIR_RE);
    if (agentSkillsMatch) {
      const slug = agentSkillsMatch[1]?.toLowerCase();
      if (slug && isValidSkillName(slug)) {
        return {
          skillId: slug,
          skillName: slug,
          group: inferSkillGroup(slug),
          trigger: 'read_skill',
        };
      }
    }

    const directSkillMdMatch = candidate.match(DIRECT_SKILL_MD_RE);
    if (directSkillMdMatch) {
      const slug = directSkillMdMatch[1]?.toLowerCase();
      if (slug && slug !== 'skills' && isValidSkillName(slug)) {
        return {
          skillId: slug,
          skillName: slug,
          group: inferSkillGroup(slug),
          trigger: 'read_skill',
        };
      }
    }
  }

  const combined = `${toolName} ${detail ?? ''}`;

  if (HOME_DEVELOPERS_MCP_RE.test(combined)) {
    return {
      skillId: 'google-home-developers',
      skillName: 'Google Home Developers',
      category: 'Google MCP',
      group: 'find',
      trigger: 'mcp_tool',
    };
  }

  if (HEALTH_DEVELOPERS_MCP_RE.test(combined)) {
    return {
      skillId: 'google-health-developers',
      skillName: 'Google Health Developers',
      category: 'Google MCP',
      group: 'find',
      trigger: 'mcp_tool',
    };
  }

  if (DEVELOPER_KNOWLEDGE_MCP_RE.test(combined)) {
    return {
      skillId: 'retrieving-developer-knowledge',
      skillName: 'Retrieving Developer Knowledge',
      category: 'Developer Knowledge MCP',
      group: 'find',
      trigger: 'mcp_tool',
    };
  }

  return null;
}
