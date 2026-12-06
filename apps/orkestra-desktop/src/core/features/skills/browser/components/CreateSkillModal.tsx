import type { HostRef } from '@orkestra/core/primitives/host/api';
import {
  DEFAULT_SKILL_AGENT_TARGETS,
  SKILL_AGENT_TARGETS,
  isValidSkillName,
  type SkillAgentTarget,
  type SkillScope,
} from '@orkestra/core/primitives/skills/api';
import { Button, Checkbox, Dialog, Input, Label, Textarea } from '@orkestra/ui/react/primitives';
import { useQueryClient } from '@tanstack/react-query';
import React, { useState } from 'react';
import { useModalController } from '@core/manifests/browser/modal-api';
import { ConfirmButton } from '@core/primitives/keybindings/browser/confirm-button';
import { defineModal } from '@core/primitives/modals/react';
import { useCloseGuard } from '@core/primitives/modals/react/use-close-guard';
import { captureTelemetry } from '@core/primitives/telemetry/browser/telemetry-client';
import { getSkillsClient } from '../client';

export interface CreateSkillModalProps {
  host: HostRef;
  defaultScope?: SkillScope;
  defaultProjectPath?: string;
  defaultAgents?: SkillAgentTarget[];
}

export function CreateSkillModal({
  host,
  defaultScope = 'global',
  defaultProjectPath = '',
  defaultAgents,
}: CreateSkillModalProps) {
  const { complete, dismiss } = useModalController('createSkillModal');
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [content, setContent] = useState('');
  const [scope, setScope] = useState<SkillScope>(defaultScope);
  const [projectPath, setProjectPath] = useState<string>(defaultProjectPath);
  const [selectedAgents, setSelectedAgents] = useState<SkillAgentTarget[]>(() =>
    defaultAgents && defaultAgents.length > 0
      ? [...defaultAgents]
      : [...DEFAULT_SKILL_AGENT_TARGETS]
  );
  const [createError, setCreateError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);

  useCloseGuard(isCreating);

  const toggleAgent = (agentId: SkillAgentTarget) => {
    setCreateError(null);
    setSelectedAgents((prev) =>
      prev.includes(agentId) ? prev.filter((item) => item !== agentId) : [...prev, agentId]
    );
  };

  const handleCreateSkill = async () => {
    setCreateError(null);

    const trimmedName = name.trim();
    if (!isValidSkillName(trimmedName)) {
      setCreateError('Name must be lowercase letters, numbers, and hyphens (2-64 chars).');
      return;
    }
    if (!description.trim()) {
      setCreateError('Description is required.');
      return;
    }
    if (scope === 'project' && !projectPath.trim()) {
      setCreateError('Project directory path is required for project-scoped skills.');
      return;
    }
    if (selectedAgents.length === 0) {
      setCreateError('Select at least one target agent.');
      return;
    }

    setIsCreating(true);
    try {
      const client = await getSkillsClient();
      const result = await client.create({
        host,
        name: trimmedName,
        description: description.trim(),
        content: content.trim(),
        scope,
        projectPath: scope === 'project' ? projectPath.trim() : undefined,
        agents: selectedAgents,
      });

      if (!result.success) {
        setCreateError(result.error.message || 'Failed to create skill');
        return;
      }

      captureTelemetry('skill_created');
      complete();
      void queryClient.invalidateQueries({ queryKey: ['skills', 'catalog'] });
      void queryClient.invalidateQueries({ queryKey: ['skills', 'project', host] });
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : 'Failed to create skill');
    } finally {
      setIsCreating(false);
    }
  };

  return (
    <>
      <Dialog.Header>
        <div className="flex flex-col gap-0.5">
          <Dialog.Title>New Skill</Dialog.Title>
        </div>
      </Dialog.Header>

      <Dialog.Body>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="skill-name">Name</Label>
            <Input
              id="skill-name"
              placeholder="my-skill"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setCreateError(null);
              }}
              className="text-sm"
            />
            <p className="text-muted-foreground text-[10px]">
              Lowercase letters, numbers, and hyphens
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="skill-desc">Description</Label>
            <Input
              id="skill-desc"
              placeholder="What does this skill do?"
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                setCreateError(null);
              }}
              className="text-sm"
            />
          </div>

          <div className="space-y-2.5 rounded-md border border-border bg-background-2/50 p-3">
            <div className="flex items-center justify-between gap-2">
              <Label className="text-xs font-medium">Installation Scope</Label>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant={scope === 'global' ? 'primary' : 'secondary'}
                  onClick={() => {
                    setScope('global');
                    setCreateError(null);
                  }}
                >
                  Global
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={scope === 'project' ? 'primary' : 'secondary'}
                  onClick={() => {
                    setScope('project');
                    setCreateError(null);
                  }}
                >
                  Project
                </Button>
              </div>
            </div>

            {scope === 'project' && (
              <div className="space-y-1">
                <Label
                  htmlFor="create-skill-project-path"
                  className="text-[11px] text-foreground-muted"
                >
                  Project directory
                </Label>
                <Input
                  id="create-skill-project-path"
                  placeholder="/path/to/project"
                  value={projectPath}
                  onChange={(e) => {
                    setProjectPath(e.target.value);
                    setCreateError(null);
                  }}
                  className="font-mono text-xs"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Target Agents</Label>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {SKILL_AGENT_TARGETS.map((target) => {
                  const checked = selectedAgents.includes(target.id);
                  return (
                    <label
                      key={target.id}
                      className="flex cursor-pointer items-center gap-2 rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-xs hover:bg-background-2"
                    >
                      <Checkbox checked={checked} onCheckedChange={() => toggleAgent(target.id)} />
                      <span className="truncate">{target.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="skill-content">Instructions</Label>
            <Textarea
              id="skill-content"
              placeholder="Write the skill instructions here. The YAML frontmatter (name and description) will be added automatically."
              value={content}
              onChange={(e) => {
                setContent(e.target.value);
                setCreateError(null);
              }}
              className="field-sizing-fixed h-52 max-h-[36dvh] resize-y overflow-y-auto font-mono text-sm"
            />
            <p className="text-muted-foreground text-[10px]">
              Define what this skill does and how agents should use it
            </p>
          </div>

          {createError && <p className="text-destructive text-xs">{createError}</p>}
        </div>
      </Dialog.Body>

      <Dialog.Footer className="gap-2 sm:gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={dismiss} disabled={isCreating}>
          Cancel
        </Button>
        <ConfirmButton
          variant="primary"
          type="button"
          onClick={() => void handleCreateSkill()}
          size="sm"
          disabled={isCreating}
        >
          {isCreating ? 'Creating...' : 'Create'}
        </ConfirmButton>
      </Dialog.Footer>
    </>
  );
}

export const createSkillModal = defineModal<void>()({
  id: 'createSkillModal',
  component: CreateSkillModal,
});
