import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/index.css';

type ErrorBoundaryState = {
  error: Error | null;
};

class RootErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[Sovra] Render hatası yakalandı:', error, info.componentStack);
  }

  private handleReload = (): void => {
    this.setState({ error: null });
    try {
      window.location.reload();
    } catch {
      // Yenileme başarısızsa yalnızca hata durumunu temizle.
    }
  };

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div
        style={{
          minHeight: '100dvh',
          background: '#08090C',
          color: '#F3F4F7',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
          textAlign: 'center',
          gap: '12px',
          fontFamily: 'system-ui, -apple-system, sans-serif',
        }}
      >
        <div style={{ fontSize: '18px', fontWeight: 600 }}>Bir ekran hatası oluştu</div>
        <div
          style={{
            fontSize: '13px',
            color: '#868D9C',
            maxWidth: '320px',
            wordBreak: 'break-word',
          }}
        >
          {this.state.error.message || 'Beklenmeyen bir hata nedeniyle görünüm sıfırlandı.'}
        </div>
        <button
          type="button"
          onClick={this.handleReload}
          style={{
            marginTop: '8px',
            padding: '10px 20px',
            borderRadius: '10px',
            border: '1px solid rgba(255,255,255,0.24)',
            background: '#272C38',
            color: '#FFFFFF',
            fontWeight: 600,
            fontSize: '14px',
          }}
        >
          Yeniden yükle
        </button>
      </div>
    );
  }
}

window.addEventListener('unhandledrejection', (event) => {
  console.warn('[Sovra] Yakalanmayan promise hatası:', event.reason);
});

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <RootErrorBoundary>
        <App />
      </RootErrorBoundary>
    </StrictMode>
  );
}
