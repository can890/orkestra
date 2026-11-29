import { isInternalAppUrl } from '@main/host/external-link-policy';

export type WireSenderFacts = {
  /** `webContents.id` of the frame asking for a wire port. */
  senderId: number;
  /** `webContents.id` of the live main window; `null` when there is none. */
  mainWindowId: number | null;
  /** Whether the request came from the top-level frame of its web contents. */
  isMainFrame: boolean;
  /** URL of the requesting frame. */
  frameUrl: string;
  /** URL the main window's renderer is loaded from. */
  rendererUrl: string;
};

/**
 * The desktop wire carries every privileged procedure (terminals, files, settings, secrets), so a
 * port is only handed to the app's own renderer: the main window's top-level frame, showing a page
 * of the renderer origin. A child window, an iframe, a guest page or a navigated-away main window
 * that somehow reaches the IPC channel gets nothing.
 */
export function isTrustedWireSender(facts: WireSenderFacts): boolean {
  return (
    facts.mainWindowId !== null &&
    facts.senderId === facts.mainWindowId &&
    facts.isMainFrame &&
    isInternalAppUrl(facts.frameUrl, facts.rendererUrl)
  );
}
