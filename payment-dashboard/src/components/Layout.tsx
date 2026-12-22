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

export interface LayoutProps {
  children: React.ReactNode;
  network?: string | null;
}

export default function Layout({ children, network }: LayoutProps) {
  return (
    <div className="layout">
      <NetworkCue network={network} />
      <main>{children}</main>
    </div>
  );
}
