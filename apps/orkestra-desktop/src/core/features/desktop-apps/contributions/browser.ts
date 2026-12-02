import { desktopAppPermissionsModal } from '../browser/desktop-app-permissions-modal';
import { desktopAppsViewRuntime } from '../browser/desktop-apps-view';
import { installDesktopAppModal } from '../browser/install-desktop-app-modal';

export const desktopAppsBrowserContributions = {
  views: [desktopAppsViewRuntime],
  modalDefs: [installDesktopAppModal, desktopAppPermissionsModal],
} as const;
