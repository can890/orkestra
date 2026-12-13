declare global {
  interface Window {
    electronAPI: {
      getPathForFile: (file: File) => string;
      requestWirePort: (channel: string) => Promise<void>;
      onBootStuck: (callback: (payload: { stuckPhase: string }) => void) => () => void;
      requestBootEscape: (action: 'restart' | 'open-recovery') => Promise<void>;
      reportBootUsable: () => void;
      heySovraOverlay?: {
        hide: () => void;
        focus: () => void;
        setIgnoreMouseEvents: (ignore: boolean) => void;
        openMainWindow: () => void;
        /** Uygulama içi baloncuk açıldı: köşe penceresini gizle. */
        yieldToDock?: () => void;
        openTask: (task: { projectId: string; taskId: string; conversationId: string }) => void;
        onVisibilityChange: (callback: (visible: boolean) => void) => () => void;
      };
    };
  }
}

export {};
