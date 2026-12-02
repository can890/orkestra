import { contextBridge, ipcRenderer } from 'electron';

const INVOKE_CHANNEL = 'sovra:desktop-app:invoke';
const EVENT_CHANNEL = 'sovra:desktop-app:event';

type BridgeEvent = {
  type: string;
  payload?: unknown;
};

type EventListener = (event: BridgeEvent) => void;

const listeners = new Set<EventListener>();

ipcRenderer.on(EVENT_CHANNEL, (_ipcEvent, data: BridgeEvent) => {
  if (!data || typeof data.type !== 'string') return;
  for (const listener of listeners) {
    try {
      listener(data);
    } catch {
      // Kullanıcı dinleyicisi diğer dinleyicileri bozmasın.
    }
  }
});

function invoke<T = unknown>(method: string, args: Record<string, unknown> = {}): Promise<T> {
  return ipcRenderer.invoke(INVOKE_CHANNEL, { method, args }) as Promise<T>;
}

function subscribe(type: string, callback: (payload: unknown) => void): () => void {
  const wrapped: EventListener = (event) => {
    if (event.type === type) {
      callback(event.payload);
    }
  };
  listeners.add(wrapped);
  return () => {
    listeners.delete(wrapped);
  };
}

const desktopApi = {
  app: {
    getInfo: () => invoke('app.getInfo'),
    getPermissions: () => invoke('app.getPermissions'),
    requestPermission: (permission: string, reason?: string) =>
      invoke('app.requestPermission', { permission, reason }),
    show: () => invoke('app.show'),
    hide: () => invoke('app.hide'),
    quit: () => invoke('app.quit'),
    setAlwaysOnTop: (enabled: boolean) => invoke('app.setAlwaysOnTop', { enabled }),
    setBadge: (text: string) => invoke('app.setBadge', { text }),
  },
  notifications: {
    send: (options: { title: string; body?: string; silent?: boolean; tag?: string }) =>
      invoke('notifications.send', options),
    onClick: (callback: (payload: unknown) => void) => subscribe('notification-click', callback),
  },
  menuBar: {
    enable: (options?: {
      title?: string;
      tooltip?: string;
      items?: Array<{
        id?: string;
        label?: string;
        type?: 'normal' | 'separator';
        enabled?: boolean;
        checked?: boolean;
      }>;
    }) => invoke('menuBar.enable', options ?? {}),
    setTitle: (title: string) => invoke('menuBar.setTitle', { title }),
    setTooltip: (tooltip: string) => invoke('menuBar.setTooltip', { tooltip }),
    setMenu: (
      items: Array<{
        id?: string;
        label?: string;
        type?: 'normal' | 'separator';
        enabled?: boolean;
        checked?: boolean;
      }>
    ) => invoke('menuBar.setMenu', { items }),
    disable: () => invoke('menuBar.disable'),
    onClick: (callback: () => void) => subscribe('menubar-click', () => callback()),
    onMenuClick: (callback: (item: { id: string }) => void) =>
      subscribe('menubar-item-click', (payload) => {
        if (payload && typeof payload === 'object' && 'id' in payload) {
          callback(payload as { id: string });
        }
      }),
  },
  shortcuts: {
    register: (accelerator: string, id?: string) =>
      invoke('shortcuts.register', { accelerator, id }),
    unregister: (accelerator: string) => invoke('shortcuts.unregister', { accelerator }),
    unregisterAll: () => invoke('shortcuts.unregisterAll'),
    onTrigger: (callback: (info: { id: string; accelerator: string }) => void) =>
      subscribe('shortcut-trigger', (payload) => {
        if (payload && typeof payload === 'object') {
          callback(payload as { id: string; accelerator: string });
        }
      }),
  },
  storage: {
    get: (key: string) => invoke('storage.get', { key }),
    set: (key: string, value: unknown) => invoke('storage.set', { key, value }),
    remove: (key: string) => invoke('storage.remove', { key }),
    keys: () => invoke<string[]>('storage.keys'),
    clear: () => invoke('storage.clear'),
  },
  ai: {
    complete: (options: {
      prompt: string;
      systemPrompt?: string;
      maxTokens?: number;
      temperature?: number;
    }) => invoke<{ text: string; model: string }>('ai.complete', options),
  },
  connectors: {
    list: () => invoke('connectors.list'),
    listTools: (server: string) => invoke('connectors.listTools', { server }),
    callTool: (server: string, tool: string, args?: Record<string, unknown>) =>
      invoke('connectors.callTool', { server, tool, arguments: args ?? {} }),
  },
  fs: {
    readText: (path: string) => invoke<string>('fs.readText', { path }),
    writeText: (path: string, content: string) => invoke('fs.writeText', { path, content }),
    readdir: (path: string) =>
      invoke<Array<{ name: string; isDirectory: boolean; isFile: boolean }>>('fs.readdir', {
        path,
      }),
    stat: (path: string) => invoke('fs.stat', { path }),
    exists: (path: string) => invoke<boolean>('fs.exists', { path }),
    mkdir: (path: string) => invoke('fs.mkdir', { path }),
    remove: (path: string, opts?: { recursive?: boolean }) =>
      invoke('fs.remove', { path, recursive: opts?.recursive }),
  },
  childProcess: {
    exec: (command: string, args?: string[], opts?: { cwd?: string; timeoutMs?: number }) =>
      invoke<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>(
        'childProcess.exec',
        { command, args: args ?? [], cwd: opts?.cwd, timeoutMs: opts?.timeoutMs }
      ),
  },
  clipboard: {
    readText: () => invoke<string>('clipboard.readText'),
    writeText: (text: string) => invoke('clipboard.writeText', { text }),
  },
  shell: {
    openExternal: (url: string) => invoke('shell.openExternal', { url }),
  },
  onEvent: (callback: EventListener) => {
    listeners.add(callback);
    return () => {
      listeners.delete(callback);
    };
  },
};

const apiWithAliases = {
  ...desktopApi,
  tray: desktopApi.menuBar,
};

function useCapability(capability: string): unknown {
  if (capability === 'desktop') return apiWithAliases;
  if (capability === 'storage') return desktopApi.storage;
  if (capability === 'ai') return desktopApi.ai;
  if (capability === 'connectors') return desktopApi.connectors;
  throw new Error(`Desteklenmeyen yetenek: ${capability}`);
}

contextBridge.exposeInMainWorld('sovra', {
  use: useCapability,
  desktop: apiWithAliases,
  ...apiWithAliases,
});

// Claude Desktop "Install as app" artifact'larıyla 1:1 uyumluluk köprüsü (`window.claude.use('desktop')`).
contextBridge.exposeInMainWorld('claude', {
  use: useCapability,
  complete: (prompt: string | { prompt: string; systemPrompt?: string }) =>
    typeof prompt === 'string'
      ? desktopApi.ai.complete({ prompt })
      : desktopApi.ai.complete(prompt),
  connectors: desktopApi.connectors,
  storage: desktopApi.storage,
});
