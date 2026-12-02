import { Button, ToggleGroup } from '@orkestra/ui/react/primitives';
import { AppWindow } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { useWorkspace } from '@core/features/workbench/api/browser/task-composition-context';
import { relativeToWorkspace } from '@core/features/workspaces/api/browser/workspace-path';
import { openModal } from '@core/manifests/browser/modal-api';

interface FileContentToolbarProps {
  tab: FileTabResource;
  canToggle: boolean;
}

/** Top bar shown on every file tab: file path on the left, Raw/Preview tabs on the right. */
export const FileContentToolbar = observer(function FileContentToolbar({
  tab,
  canToggle,
}: FileContentToolbarProps) {
  const workspace = useWorkspace();
  const displayPath = tab.inWorkspace
    ? relativeToWorkspace(workspace.path, tab.path)
    : tab.displayPath;
  const isInstallableAppFile = /\.(html?|svg)$/i.test(tab.path) && !workspace.sshConnectionId;

  const handleInstallAsApp = () => {
    const html = tab.bufferText();
    if (!html.trim()) return;
    const baseName = (tab.path.split(/[\\/]/).pop() ?? tab.path)
      .replace(/\.(html?|svg)$/i, '')
      .replace(/[_-]+/g, ' ')
      .trim();
    void openModal('installDesktopAppModal', {
      initialName: baseName || 'Masaüstü Uygulaması',
      html,
      source: {
        kind: 'file',
        filePath: tab.path,
        workspacePath: workspace.path,
      },
    });
  };

  return (
    <div className="flex h-[41px] shrink-0 items-center justify-between gap-2 border-b border-border bg-(--em-surface) px-2">
      <span
        className="min-w-0 flex-1 truncate text-xs text-foreground-passive"
        title={tab.displayPath}
      >
        {displayPath}
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        {isInstallableAppFile && (
          <Button
            size="xs"
            variant="secondary"
            title="Bu HTML/SVG aracını kendi simgesi ve penceresiyle masaüstü uygulaması olarak kur (canlı dosya senkronizasyonuyla)"
            onClick={handleInstallAsApp}
          >
            <AppWindow className="mr-1 size-3" />
            Uygulama olarak kur
          </Button>
        )}
        {canToggle && (
          <ToggleGroup.Root
            multiple={false}
            value={[tab.viewMode]}
            onValueChange={([value]) => {
              if (value === 'preview' || value === 'source') tab.setViewMode(value);
            }}
          >
            <ToggleGroup.Item size="sm" value="source" className="text-xs">
              Raw
            </ToggleGroup.Item>
            <ToggleGroup.Item size="sm" value="preview" className="text-xs">
              Preview
            </ToggleGroup.Item>
          </ToggleGroup.Root>
        )}
      </div>
    </div>
  );
});
