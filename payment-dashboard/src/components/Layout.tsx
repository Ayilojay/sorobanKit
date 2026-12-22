import React from 'react';

export type NetworkName = 'mainnet' | 'testnet';

/**
 * Resolve the active network from the existing configuration.
 * Falls back to 'testnet' for missing/unknown values so the cue never
 * silently claims mainnet when the environment is ambiguous.
 */
export function resolveNetwork(raw?: string | null): NetworkName {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'mainnet' || value === 'public' || value === 'production') {
    return 'mainnet';
  }
  return 'testnet';
}

const NETWORK_ENV =
  (typeof import.meta !== 'undefined' &&
    (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_NETWORK) ||
  (typeof process !== 'undefined' ? process.env?.NEXT_PUBLIC_NETWORK : undefined);

export interface NetworkCueProps {
  network?: string | null;
}

/**
 * Persistent, accessible visual cue distinguishing testnet from mainnet.
 * Uses semantic text (not color alone) and stays visible on mobile and desktop.
 */
export function NetworkCue({ network }: NetworkCueProps) {
  const resolved = resolveNetwork(network ?? NETWORK_ENV);
  const isMainnet = resolved === 'mainnet';
  const label = isMainnet ? 'Mainnet' : 'Testnet';
  const description = isMainnet
    ? 'You are on Mainnet. Transactions use real funds.'
    : 'You are on Testnet. Transactions use test funds only.';

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={description}
      data-network={resolved}
      style={{
        position: 'sticky',
        top: 0,
        zIndex: 1000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '0.5rem',
        padding: '0.375rem 0.75rem',
        fontSize: '0.8125rem',
        fontWeight: 600,
        letterSpacing: '0.02em',
        color: isMainnet ? '#ffffff' : '#1a1a1a',
        backgroundColor: isMainnet ? '#b91c1c' : '#facc15',
        borderBottom: isMainnet ? '1px solid #7f1d1d' : '1px solid #ca8a04',
      }}
    >
      <span aria-hidden="true">{isMainnet ? '\u25CF' : '\u25B2'}</span>
      <span>{label}</span>
      <span style={{ fontWeight: 400 }}>
        {isMainnet ? '\u2014 real funds' : '\u2014 test funds only'}
      </span>
    </div>
  );
}

export type ConnectionState = 'online' | 'offline' | 'degraded' | 'loading' | 'error';

export interface AccountInfo {
  /** Human-readable account label (e.g. display name or wallet name). */
  label?: string | null;
  /** Public key / address. Truncated before rendering; never log or expose secrets. */
  publicKey?: string | null;
}

export interface HeaderStatusSummary {
  network: NetworkName;
  accountLabel: string | null;
  accountAddress: string | null;
  connectionState: ConnectionState;
  connectionMessage: string;
  isActionable: boolean;
}

const CONNECTION_MESSAGES: Record<ConnectionState, string> = {
  online: 'Connected',
  offline: 'You are offline. Reconnect to continue.',
  degraded: 'Connection is degraded. Some actions may be delayed.',
  loading: 'Checking connection\u2026',
  error: 'Unable to reach the network. Retry in a moment.',
};

const VALID_CONNECTION_STATES: readonly ConnectionState[] = [
  'online',
  'offline',
  'degraded',
  'loading',
  'error',
];

/**
 * Normalize an arbitrary connection state value to a known state.
 * Unknown values fall back to 'error' so the UI never claims a healthy
 * connection when the state is ambiguous.
 */
export function resolveConnectionState(raw?: string | null): ConnectionState {
  const value = (raw ?? '').trim().toLowerCase();
  if ((VALID_CONNECTION_STATES as readonly string[]).includes(value)) {
    return value as ConnectionState;
  }
  return 'error';
}

/**
 * Truncate a public key/address for display using the existing short-address
 * convention (first 6 + last 4 characters). Returns null for empty input.
 */
export function truncateAddress(address?: string | null): string | null {
  const value = (address ?? '').trim();
  if (!value) return null;
  if (value.length <= 12) return value;
  return `${value.slice(0, 6)}\u2026${value.slice(-4)}`;
}

/**
 * Derive a single summary object for the header from the raw props.
 * This is the only place the header reads account/network/connection state.
 */
export function deriveHeaderStatusSummary(
  network?: string | null,
  account?: AccountInfo | null,
  connectionState?: string | null,
): HeaderStatusSummary {
  const resolvedNetwork = resolveNetwork(network ?? NETWORK_ENV);
  const resolvedState = resolveConnectionState(connectionState);
  const label = (account?.label ?? '').trim() || null;
  const address = truncateAddress(account?.publicKey);

  return {
    network: resolvedNetwork,
    accountLabel: label,
    accountAddress: address,
    connectionState: resolvedState,
    connectionMessage: CONNECTION_MESSAGES[resolvedState],
    isActionable: resolvedState !== 'online',
  };
}

export interface HeaderStatusSummaryProps {
  summary: HeaderStatusSummary;
}

/**
 * Account + connection status portion of the header summary.
 * Renders semantic text (not color alone) and stays visible on mobile and desktop.
 */
export function HeaderStatusSummaryView({ summary }: HeaderStatusSummaryProps) {
  const { accountLabel, accountAddress, connectionState, connectionMessage } = summary;
  const accountText = accountLabel ?? accountAddress ?? 'No account connected';
  const showAddress = accountLabel && accountAddress ? accountAddress : null;

  return (
    <div
      className="header-status-summary"
      data-testid="header-status-summary"
      data-connection-state={connectionState}
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '0.5rem',
        padding: '0.5rem 0.75rem',
        fontSize: '0.8125rem',
        borderBottom: '1px solid rgba(0, 0, 0, 0.1)',
      }}
    >
      <div
        className="header-status-account"
        data-testid="header-status-account"
        style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}
      >
        <span style={{ fontWeight: 600 }}>{accountText}</span>
        {showAddress && (
          <span
            data-testid="header-status-address"
            title={showAddress}
            style={{ fontFamily: 'monospace', opacity: 0.8 }}
          >
            {showAddress}
          </span>
        )}
      </div>
      <div
        className="header-status-connection"
        role="status"
        aria-live="polite"
        data-testid="header-status-connection"
        style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}
      >
        <span aria-hidden="true">
          {connectionState === 'online'
            ? '\u25CF'
            : connectionState === 'loading'
              ? '\u25CB'
              : '\u25B2'}
        </span>
        <span>{connectionMessage}</span>
      </div>
    </div>
  );
}

export interface LayoutProps {
  children: React.ReactNode;
  network?: string | null;
  account?: AccountInfo | null;
  connectionState?: ConnectionState | string | null;
}

export default function Layout({ children, network, account, connectionState }: LayoutProps) {
  const summary = deriveHeaderStatusSummary(network, account, connectionState);

  return (
    <div className="layout">
      <header className="layout-header">
        <NetworkCue network={summary.network} />
        <HeaderStatusSummaryView summary={summary} />
      </header>
      <main>{children}</main>
    </div>
  );
}
