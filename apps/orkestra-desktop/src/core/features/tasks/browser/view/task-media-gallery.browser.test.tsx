import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TaskMediaGalleryPanel,
  useAvailableTaskMedia,
  type TaskMediaItem,
} from './task-media-gallery';

const ONE_PIXEL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0sQAAAAASUVORK5CYII=';

const mocks = vi.hoisted(() => ({
  exists: vi.fn(),
  resolve: vi.fn(),
  mediaUrl: vi.fn(),
  save: vi.fn(),
  clearCache: vi.fn(),
}));

vi.mock('@core/features/conversations/api/browser/chat/transcript-artifact-commands', () => ({
  clearResolvedArtifactCache: mocks.clearCache,
  createTranscriptArtifactExists: () => mocks.exists,
  createTranscriptArtifactResolver: () => mocks.resolve,
  createTranscriptArtifactMediaUrl: () => mocks.mediaUrl,
  createTranscriptArtifactSaver: () => mocks.save,
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

function makeImageItem(uri: string, name: string): TaskMediaItem {
  return {
    id: uri,
    uri,
    name,
    kind: 'image',
    artifact: { uri, name },
  };
}

function GalleryHarness({
  rawItems,
  projectId,
  taskId,
}: {
  rawItems: readonly TaskMediaItem[];
  projectId: string;
  taskId: string;
}) {
  const { items, refreshToken, refresh, markMissing } = useAvailableTaskMedia(
    rawItems,
    projectId,
    taskId
  );
  return (
    <div>
      <div data-testid="badge-count">{items.length}</div>
      <TaskMediaGalleryPanel
        items={items}
        projectId={projectId}
        taskId={taskId}
        refreshToken={refreshToken}
        onRefresh={refresh}
        onMissingItem={markMissing}
        onClose={() => undefined}
      />
    </div>
  );
}

async function flushUi(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

describe('TaskMediaGalleryPanel availability and hiding', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.exists.mockReset();
    mocks.resolve.mockReset();
    mocks.mediaUrl.mockReset();
    mocks.save.mockReset();
    mocks.clearCache.mockReset();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('hides missing files completely and renders only resolved images without "Dosya bulunamadı"', async () => {
    mocks.exists.mockImplementation(async (artifact: { uri: string }) =>
      artifact.uri === '/covers/present.png'
    );
    mocks.resolve.mockImplementation(async (artifact: { uri: string }) => {
      if (artifact.uri === '/covers/present.png') {
        return { url: ONE_PIXEL_PNG, dispose: () => undefined };
      }
      throw new Error('Dosya bulunamadı.');
    });

    const rawItems = [
      makeImageItem('/private/tmp/merce-senaryolar-v7.png', 'merce-senaryolar-v7.png'),
      makeImageItem('/covers/present.png', 'present.png'),
    ];

    await act(async () => {
      root.render(<GalleryHarness rawItems={rawItems} projectId="p-mix" taskId="t-mix" />);
    });
    await flushUi();

    expect(host.querySelector('[data-testid="badge-count"]')?.textContent).toBe('1');
    expect(host.textContent).toContain('present.png');
    expect(host.textContent).not.toContain('merce-senaryolar-v7.png');
    expect(host.textContent).not.toContain('Dosya bulunamadı');
    const imgs = host.querySelectorAll('img');
    expect(imgs.length).toBe(1);
    expect(imgs[0]?.getAttribute('src')).toBe(ONE_PIXEL_PNG);
  });

  it('hides the gallery panel completely when all media files are missing', async () => {
    mocks.exists.mockResolvedValue(false);

    const rawItems = [
      makeImageItem('/private/tmp/merce-senaryolar-v7.png', 'merce-senaryolar-v7.png'),
    ];

    await act(async () => {
      root.render(<GalleryHarness rawItems={rawItems} projectId="p-empty" taskId="t-empty" />);
    });
    await flushUi();

    expect(host.querySelector('[data-testid="badge-count"]')?.textContent).toBe('0');
    expect(host.querySelector('aside')).toBeNull();
    expect(host.textContent).not.toContain('Dosya bulunamadı');
  });

  it('removes an image card and updates the count if resolving fails at render time', async () => {
    mocks.exists.mockResolvedValue(true);
    mocks.resolve.mockRejectedValue(new Error('Dosya bulunamadı.'));
    mocks.mediaUrl.mockRejectedValue(new Error('Dosya bulunamadı.'));

    const rawItems = [makeImageItem('/tmp/vanished-after-probe.png', 'vanished-after-probe.png')];

    await act(async () => {
      root.render(<GalleryHarness rawItems={rawItems} projectId="p-late" taskId="t-late" />);
    });
    await flushUi();

    expect(host.querySelector('[data-testid="badge-count"]')?.textContent).toBe('0');
    expect(host.querySelector('aside')).toBeNull();
    expect(host.textContent).not.toContain('Dosya bulunamadı');
  });
});
