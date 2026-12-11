import ReactDOM from 'react-dom/client';
import '@orkestra/ui/style.css';
import './index.css';
import { HeySovraOverlayApp } from '@core/features/hey-sovra-ui/browser/hey-sovra-overlay';
import { ErrorBoundary } from '@renderer/error-boundary';
import { seedDesktopWire } from '@renderer/lib/runtime/seed-desktop-wire';

document.documentElement.classList.add('hey-sovra-overlay-surface');
seedDesktopWire();

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <ErrorBoundary>
    <HeySovraOverlayApp />
  </ErrorBoundary>
);
