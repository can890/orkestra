import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { PdfRenderer } from './pdf-renderer';

const mocks = vi.hoisted(() => ({
  openMediaStreamUrl: vi.fn(),
  readBinaryFile: vi.fn(),
}));

vi.mock('@core/features/files/api/browser/file-content', () => ({
  openMediaStreamUrl: mocks.openMediaStreamUrl,
  readBinaryFile: mocks.readBinaryFile,
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
  });
}

describe('PdfRenderer unlimited preview', () => {
  let host: HTMLDivElement;
  let root: Root;
  let resource: FileTabResource;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    resource = new FileTabResource(
      { path: '/Users/selim/Desktop/PAKET-IRS-EIN.pdf' },
      { ref: hostFileRefFromNativePath('/Users/selim/Desktop/PAKET-IRS-EIN.pdf') }
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    resource.dispose();
    host.remove();
    vi.restoreAllMocks();
    mocks.openMediaStreamUrl.mockReset();
    mocks.readBinaryFile.mockReset();
  });

  it('streams PDFs well over 50 MB via orkestra-media:// without any size limit', async () => {
    const dispose = vi.fn();
    mocks.openMediaStreamUrl.mockResolvedValue({
      success: true,
      data: {
        url: 'orkestra-media://media/tok-huge-pdf',
        size: 250 * 1024 * 1024,
        mimeType: 'application/pdf',
        name: 'PAKET-IRS-EIN.pdf',
        dispose,
      },
    });

    await act(async () => {
      root.render(<PdfRenderer tab={resource} />);
    });
    await flush();

    const iframe = host.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('src')).toBe('orkestra-media://media/tok-huge-pdf');
    expect(host.textContent).toContain('250 MB');
    expect(host.textContent).not.toContain('boyut sınırı');
    expect(mocks.readBinaryFile).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('falls back to unlimited binary read when media stream is unavailable or path-restricted', async () => {
    mocks.openMediaStreamUrl.mockResolvedValue({
      success: false,
      error: { type: 'forbidden', message: 'restricted' },
    });
    mocks.readBinaryFile.mockResolvedValue({
      success: true,
      data: {
        bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        mimeType: 'application/pdf',
        size: 85 * 1024 * 1024,
        truncated: false,
      },
    });
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:huge-pdf');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    await act(async () => {
      root.render(<PdfRenderer tab={resource} />);
    });
    await flush();

    const iframe = host.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('src')).toBe('blob:huge-pdf');
    expect(host.textContent).toContain('85.0 MB');
    expect(host.textContent).not.toContain('boyut sınırı');
    expect(createUrl).toHaveBeenCalledOnce();

    await act(async () => root.unmount());
    expect(revokeUrl).toHaveBeenCalledWith('blob:huge-pdf');
  });
});
