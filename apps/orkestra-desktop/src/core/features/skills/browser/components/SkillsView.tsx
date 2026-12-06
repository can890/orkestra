import { LOCAL_HOST_REF } from '@orkestra/core/primitives/host/api';
import React from 'react';
import { SkillsPanel } from '@core/features/skills/contributions/browser/SkillsPanel';

export const SkillsView: React.FC = () => (
  <SkillsPanel
    host={LOCAL_HOST_REF}
    header={{
      title: 'Skills',
      description:
        'Manage and explore official Google, OpenAI, Anthropic, and Skills.sh agent skills across Antigravity, Claude, Codex, Gemini, and Kimi.',
    }}
  />
);
