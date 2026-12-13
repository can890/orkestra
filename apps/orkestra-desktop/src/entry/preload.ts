import { requestWirePort, type WindowLike } from '@orkestra/wire/rpc';
import { contextBridge, ipcRenderer, webUtils } from 'electron';

// Preload is typechecked by the node program (no DOM lib), but runs in the
// renderer where `window` exists; declare it with the structural type wire needs.
declare const window: WindowLike;

// Expose protected methods that allow the renderer process to use
contextBridge.exposeInMainWorld('electronAPI', {
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  requestWirePort: (channel: string) => requestWirePort({ ipcRenderer, window }, { channel }),
  // Boot-watchdog escape hatch. This cannot ride the wire: a hung backend
  // means the wire gateway may never register controllers, so the loading
  // state needs a direct channel to learn the boot is stuck.
  onBootStuck: (callback: (payload: { stuckPhase: string }) => void) => {
    const listener = (_event: unknown, payload: { stuckPhase: string }) => callback(payload);
    ipcRenderer.on('orkestra:boot-stuck', listener);
    return () => {
      ipcRenderer.removeListener('orkestra:boot-stuck', listener);
    };
  },
  requestBootEscape: (action: 'restart' | 'open-recovery') =>
    ipcRenderer.invoke('orkestra:boot-escape', action),
  // Boot report: the splash gate settled, i.e. the usable-workspace moment.
  // The arrival time in main is the measurement.
  reportBootUsable: () => {
    ipcRenderer.send('orkestra:boot-usable-workspace');
  },
  heySovraOverlay: {
    hide: () => {
      ipcRenderer.send('orkestra:hey-sovra-overlay:hide');
    },
    focus: () => {
      ipcRenderer.send('orkestra:hey-sovra-overlay:focus');
    },
    setIgnoreMouseEvents: (ignore: boolean) => {
      ipcRenderer.send('orkestra:hey-sovra-overlay:set-ignore-mouse', Boolean(ignore));
    },
    moveBy: (delta: { dx: number; dy: number }) => {
      ipcRenderer.send('orkestra:hey-sovra-overlay:move-by', {
        dx: Number(delta?.dx) || 0,
        dy: Number(delta?.dy) || 0,
      });
    },
    openMainWindow: () => {
      ipcRenderer.send('orkestra:hey-sovra-overlay:open-main');
    },
    yieldToDock: () => {
      ipcRenderer.send('orkestra:hey-sovra-overlay:yield');
    },
    openTask: (task: { projectId: string; taskId: string; conversationId: string }) => {
      ipcRenderer.send('orkestra:hey-sovra-overlay:open-task', task);
    },
    onVisibilityChange: (callback: (visible: boolean) => void) => {
      const listener = (_event: unknown, visible: boolean) => callback(Boolean(visible));
      ipcRenderer.on('orkestra:hey-sovra-overlay:visibility', listener);
      return () => {
        ipcRenderer.removeListener('orkestra:hey-sovra-overlay:visibility', listener);
      };
    },
  },
});
