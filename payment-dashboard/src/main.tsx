import React, { Component, Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Route, Routes, useLocation } from 'react-router-dom';
import './index.css';

const Dashboard = lazy(() => import('./pages/Dashboard'));
const Wallets = lazy(() => import('./pages/Wallets'));
const Payments = lazy(() => import('./pages/Payments'));
const Settings = lazy(() => import('./pages/Settings'));

const CHUNK_ERROR_PATTERN =
  /Loading chunk [\w-]+ failed|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;

function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  return CHUNK_ERROR_PATTERN.test(message);
}

interface ChunkErrorBoundaryProps {
  children: React.ReactNode;
  resetKey: string;
}

interface ChunkErrorBoundaryState {
  hasError: boolean;
  retryCount: number;
}

class ChunkErrorBoundary extends Component<ChunkErrorBoundaryProps, ChunkErrorBoundaryState> {
  state: ChunkErrorBoundaryState = { hasError: false, retryCount: 0 };

  static getDerivedStateFromError(error: unknown): Partial<ChunkErrorBoundaryState> {
    if (isChunkLoadError(error)) {
      return { hasError: true };
    }
    throw error;
  }

  componentDidUpdate(prevProps: ChunkErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false, retryCount: 0 });
    }
  }

  private handleRetry = () => {
    this.setState((prev) => ({ hasError: false, retryCount: prev.retryCount + 1 }));
  };

  private handleReload = () => {
    window.location.reload();
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const exhausted = this.state.retryCount >= 2;

    return (
      <div className="chunk-error" role="alert" aria-live="assertive">
        <h2>We couldn't load this page</h2>
        <p>
          A part of the dashboard failed to download. This usually happens after a new
          version is deployed or when your connection drops.
        </p>
        {exhausted ? (
          <p>
            Retrying didn't help. Reload the page to fetch the latest version, or check
            your connection and try again.
          </p>
        ) : null}
        <div className="chunk-error__actions">
          <button type="button" onClick={this.handleRetry}>
            Try again
          </button>
          <button type="button" onClick={this.handleReload}>
            Reload page
          </button>
        </div>
      </div>
    );
  }
}

function RouteFallback() {
  return (
    <div className="route-loading" role="status" aria-live="polite">
      Loading…
    </div>
  );
}

function AppRoutes() {
  const location = useLocation();
  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );

  useEffect(() => {
    const handleOnline = () => setOnline(true);
    const handleOffline = () => setOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const resetKey = `${location.pathname}${location.search}`;

  return (
    <>
      {!online ? (
        <div className="offline-banner" role="status">
          You're offline. Some pages may not load until your connection returns.
        </div>
      ) : null}
      <ChunkErrorBoundary resetKey={resetKey}>
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/wallets" element={<Wallets />} />
            <Route path="/payments" element={<Payments />} />
            <Route path="/settings" element={<Settings />} />
            <Route
              path="*"
              element={
                <div className="not-found">
                  <h2>Page not found</h2>
                  <Link to="/">Back to dashboard</Link>
                </div>
              }
            />
          </Routes>
        </Suspense>
      </ChunkErrorBoundary>
    </>
  );
}

function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
