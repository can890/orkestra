import { CollectionToolbar } from '@orkestra/ui/react/patterns';
import { Badge, Button } from '@orkestra/ui/react/primitives';
import { ArrowUpCircle, Plus, RefreshCw } from 'lucide-react';
import React from 'react';
import { useSearchFocusHotkeys } from '@core/primitives/keybindings/browser';

type SkillsToolbarProps = {
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  onCreateSkill: () => void;
  onCheckUpdates?: () => void;
  isCheckingUpdates?: boolean;
  updateCount?: number;
};

export function SkillsToolbar({
  searchQuery,
  onSearchQueryChange,
  onRefresh,
  isRefreshing,
  onCreateSkill,
  onCheckUpdates,
  isCheckingUpdates = false,
  updateCount = 0,
}: SkillsToolbarProps) {
  const searchRef = useSearchFocusHotkeys();
  return (
    <CollectionToolbar.Root>
      <CollectionToolbar.Search
        ref={searchRef}
        value={searchQuery}
        onValueChange={onSearchQueryChange}
        placeholder="Search skills…"
      />
      <CollectionToolbar.Spacer />
      <CollectionToolbar.Group>
        {onCheckUpdates && (
          <Button
            variant="secondary"
            size="sm"
            onClick={onCheckUpdates}
            disabled={isCheckingUpdates}
          >
            <ArrowUpCircle className={`h-4 w-4 ${isCheckingUpdates ? 'animate-spin' : ''}`} />
            Check Updates
            {updateCount > 0 && (
              <Badge tone="warning" variant="soft" className="ml-1">
                {updateCount}
              </Badge>
            )}
          </Button>
        )}
        <Button
          variant="secondary"
          icon
          onClick={onRefresh}
          disabled={isRefreshing}
          aria-label="Refresh catalog"
        >
          <RefreshCw
            className={`text-muted-foreground h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`}
          />
        </Button>
        <Button variant="primary" onClick={onCreateSkill}>
          <Plus className="size-4" />
          New Skill
        </Button>
      </CollectionToolbar.Group>
    </CollectionToolbar.Root>
  );
}
