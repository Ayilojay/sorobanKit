import { Component, Suspense, lazy, useCallback, useEffect, useState } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

const DashboardRoutes = lazy(() => import('./routes/DashboardRoutes'));

const CHUNK_ERROR_PATTERN =
  /Loading chunk [\w-]+ failed|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;

function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  return CHUNK_ERROR_PATTERN.test(message);
}

function describeError(error: unknown): string {
  if (isChunkLoadError(error)) {
    return 'A part of the dashboard failed to load. This usually happens after a new version is deployed or when the network is unavailable.';
  }
  return 'Something went wrong while loading this view. You can retry, and if the problem persists, reload the page.';
}

interface ChunkErrorBoundaryProps {
  children: ReactNode;
  onRetry: () => void;
  resetKey: string;
}

interface ChunkErrorBoundaryState {
  error: unknown;
  hasError: boolean;
}

class ChunkErrorBoundary extends Component<ChunkErrorBoundaryProps, ChunkErrorBoundaryState> {
  state: ChunkErrorBoundaryState = { error: null, hasError: false };

  static getDerivedStateFromError(error: unknown): ChunkErrorBoundaryState {
    return { error, hasError: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Keep diagnostics actionable without logging payloads or account data.
    if (isChunkLoadError(error)) {
      console.warn('[dashboard] lazy route chunk failed to load', {
        componentStack: info.componentStack,
      });
    }
  }

  componentDidUpdate(prevProps: ChunkErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null, hasError: false });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null, hasError: false });
    this.props.onRetry();
  };

  private handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const chunkFailure = isChunkLoadError(this.state.error);

    return (
      <div role="alert" className="chunk-recovery">
        <h2>{chunkFailure ? 'Unable to load this section' : 'Something went wrong'}</h2>
        <p>{describeError(this.state.error)}</p>
        <div className="chunk-recovery__actions">
          <button type="button" onClick={this.handleRetry}>
            Try again
          </button>
          {chunkFailure ? (
            <button type="button" onClick={this.handleReload}>
              Reload page
            </button>
          ) : null}
        </div>
      </div>
    );
  }
}

interface AppProps {
  accountId?: string;
}

export default function App({ accountId }: AppProps) {
  const [retryCount, setRetryCount] = useState(0);
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const handleRetry = useCallback(() => {
    setRetryCount((count) => count + 1);
  }, []);

  // Reset the boundary when the account changes or connectivity returns so a
  // stale chunk failure does not block the newly selected account.
  const resetKey = `${accountId ?? 'default'}:${isOnline ? 'online' : 'offline'}:${retryCount}`;

  return (
    <ChunkErrorBoundary resetKey={resetKey} onRetry={handleRetry}>
      <Suspense fallback={<div role="status">Loading dashboard…</div>}>
        <DashboardRoutes key={resetKey} accountId={accountId} />
      </Suspense>
    </ChunkErrorBoundary>
  );
}
