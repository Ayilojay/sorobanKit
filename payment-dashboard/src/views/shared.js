import { 
  StellarWalletsKit, 
  WalletNetwork,
  FreighterModule, 
  xBullModule,
  AlbedoModule,
  LobstrModule
} from '@creit.tech/stellar-wallets-kit';
import { useEffect, useRef, useState } from 'react';
import {
  describeApiError,
  getApiErrorDetails,
} from '../api/errorCatalog';

export { API_BASE } from '../api/baseUrl';
export {
  formatAssetAmount,
  parseAssetAmount,
  formatAmountInput,
  normalizeAmountString,
} from '../utils/amounts';
export { Dialog } from '../components/Dialog';
export { usePrefersReducedMotion } from '../hooks/usePrefersReducedMotion';

/**
 * Shared, accessible state components.
 *
 * These cover the four cross-cutting UI states: empty results, loading,
 * retryable errors, and partial data (when a secondary request fails but the
 * primary content is still usable). Each component exposes a slot for
 * page-specific recovery actions so pages keep their own affordances while
 * sharing markup, ARIA semantics, and styling hooks.
 */

/**
 * @typedef {{
 *   title?: import('react').ReactNode,
 *   description?: import('react').ReactNode,
 *   action?: import('react').ReactNode,
 *   icon?: import('react').ReactNode,
 *   className?: string,
 *   testId?: string
 * }} EmptyStateProps
 */

/**
 * Renders the "no results" state. This is intentionally distinct from an
 * error: it uses `role="status"` (polite) rather than `role="alert"`.
 *
 * @param {EmptyStateProps} props
 */
export const EmptyState = ({
  title = 'Nothing here yet',
  description,
  action,
  icon,
  className,
  testId = 'empty-state',
}) => (
  <div
    className={['state-panel', 'state-panel--empty', className].filter(Boolean).join(' ')}
    role="status"
    aria-live="polite"
    data-testid={testId}
  >
    {icon ? (
      <div className="state-panel__icon" aria-hidden="true">
        {icon}
      </div>
    ) : null}
    <p className="state-panel__title">{title}</p>
    {description ? <p className="state-panel__description">{description}</p> : null}
    {action ? <div className="state-panel__actions">{action}</div> : null}
  </div>
);

/**
 * @typedef {{
 *   label?: string,
 *   description?: import('react').ReactNode,
 *   className?: string,
 *   testId?: string
 * }} LoadingStateProps
 */

/**
 * Renders a loading indicator. The visible label is announced politely via a
 * live region; the spinner itself is decorative.
 *
 * @param {LoadingStateProps} props
 */
export const LoadingState = ({
  label = 'Loading…',
  description,
  className,
  testId = 'loading-state',
}) => (
  <div
    className={['state-panel', 'state-panel--loading', className].filter(Boolean).join(' ')}
    role="status"
    aria-live="polite"
    aria-busy="true"
    data-testid={testId}
  >
    <span className="state-panel__spinner" aria-hidden="true" />
    <p className="state-panel__title">{label}</p>
    {description ? <p className="state-panel__description">{description}</p> : null}
  </div>
);

/**
 * @typedef {{
 *   title?: import('react').ReactNode,
 *   description?: import('react').ReactNode,
 *   onRetry?: () => void,
 *   retryLabel?: string,
 *   action?: import('react').ReactNode,
 *   className?: string,
 *   testId?: string
 * }} RetryStateProps
 */

/**
 * Renders a recoverable error. Uses `role="alert"` so assistive technology is
 * notified immediately. `onRetry` renders a default retry button; `action`
 * lets a page supply a bespoke recovery control instead (or in addition).
 *
 * @param {RetryStateProps} props
 */
export const RetryState = ({
  title = 'Something went wrong',
  description,
  onRetry,
  retryLabel = 'Try again',
  action,
  className,
  testId = 'retry-state',
}) => (
  <div
    className={['state-panel', 'state-panel--error', className].filter(Boolean).join(' ')}
    role="alert"
    aria-live="assertive"
    data-testid={testId}
  >
    <p className="state-panel__title">{title}</p>
    {description ? <p className="state-panel__description">{description}</p> : null}
    {onRetry || action ? (
      <div className="state-panel__actions">
        {onRetry ? (
          <button type="button" className="state-panel__retry" onClick={onRetry}>
            {retryLabel}
          </button>
        ) : null}
        {action}
      </div>
    ) : null}
  </div>
);

/**
 * @typedef {{
 *   message?: import('react').ReactNode,
 *   action?: import('react').ReactNode,
 *   onDismiss?: () => void,
 *   dismissLabel?: string,
 *   className?: string,
 *   testId?: string
 * }} PartialDataBannerProps
 */

/**
 * Non-blocking banner shown when a secondary request fails but the primary
 * content remains usable. Announced politely so it does not interrupt the
 * user's current task.
 *
 * @param {PartialDataBannerProps} props
 */
export const PartialDataBanner = ({
  message = 'Some information could not be loaded. Showing what is available.',
  action,
  onDismiss,
  dismissLabel = 'Dismiss',
  className,
  testId = 'partial-data-banner',
}) => (
  <div
    className={['state-banner', 'state-banner--partial', className].filter(Boolean).join(' ')}
    role="status"
    aria-live="polite"
    data-testid={testId}
  >
    <p className="state-banner__message">{message}</p>
    {action || onDismiss ? (
      <div className="state-banner__actions">
        {action}
        {onDismiss ? (
          <button
            type="button"
            className="state-banner__dismiss"
            onClick={onDismiss}
            aria-label={dismissLabel}
          >
            {dismissLabel}
          </button>
        ) : null}
      </div>
    ) : null}
  </div>
);

export const CONTRACT_ID = 'CDNQ7OMHIFOLZHOKWQLOGDW7CF3DRMKXJC6OULNGNBWF4O4NO2NEIGER';
export const TREASURY_ADDRESS = 'GAAFWEZKDYPXLTQGKQ3F23TXWYQUDAYTDW7P7VUQSVJFW2GWC4Y6LWST';
export const TOKEN_ADDRESS = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
export const DEFAULT_FEDERATION_DOMAIN = 'localhost';
export const HORIZON_BASE = 'https://horizon-testnet.stellar.org';
export const ANALYTICS_WINDOW_MS = 60 * 60 * 1000;
export const ANALYTICS_PAGE_LIMIT = 200;
export const ANALYTICS_MAX_PAGES = 5;
export const ANALYTICS_REFRESH_MS = 60 * 1000;
export const NAV_STORAGE_KEY = 'stellar-nav-open';
export const DENSITY_STORAGE_KEY = 'stellar-table-density';
export const DENSITIES = /** @type {const} */ (['comfortable', 'compact']);
export const DEFAULT_DENSITY = 'comfortable';

/**
 * Reads the persisted table density preference.
 *
 * Falls back to `comfortable` (the historical default) when storage is
 * unavailable, throws, or holds an unrecognized value.
 *
 * @returns {'comfortable' | 'compact'}
 */
export const readStoredDensity = () => {
  try {
    const stored = window.localStorage.getItem(DENSITY_STORAGE_KEY);
    if (stored === 'compact' || stored === 'comfortable') {
      return stored;
    }
  } catch {
    // Storage can be unavailable (private mode, blocked cookies, SSR).
  }

  return DEFAULT_DENSITY;
};

/**
 * Persists the table density preference, ignoring storage failures so the
 * in-memory choice still applies for the current session.
 *
 * @param {'comfortable' | 'compact'} density
 */
const writeStoredDensity = (density) => {
  try {
    window.localStorage.setItem(DENSITY_STORAGE_KEY, density);
  } catch {
    // Ignore: the preference simply won't survive a reload.
  }
};

/**
 * @returns {['comfortable' | 'compact', (density: 'comfortable' | 'compact') => void]}
 */
export const useTableDensity = () => {
  const [density, setDensityState] = useState(readStoredDensity);

  const setDensity = (next) => {
    const normalized = DENSITIES.includes(next) ? next : DEFAULT_DENSITY;
    setDensityState(normalized);
    writeStoredDensity(normalized);
  };

  return [density, setDensity];
};

/**
 * Statuses recognized by `StatusPill`. Anything else renders with the
 * `unknown` token so unrecognized server states stay visible but neutral.
 */
const STATUS_PILL_TOKENS = /** @type {const} */ ({
  success: { token: 'success', icon: '✓', label: 'Success' },
  completed: { token: 'success', icon: '✓', label: 'Completed' },
  confirmed: { token: 'success', icon: '✓', label: 'Confirmed' },
  pending: { token: 'pending', icon: '◷', label: 'Pending' },
  processing: { token: 'pending', icon: '◷', label: 'Processing' },
  warning: { token: 'warning', icon: '!', label: 'Warning' },
  failed: { token: 'danger', icon: '✕', label: 'Failed' },
  error: { token: 'danger', icon: '✕', label: 'Error' },
  cancelled: { token: 'danger', icon: '✕', label: 'Cancelled' },
  canceled: { token: 'danger', icon: '✕', label: 'Canceled' },
  expired: { token: 'danger', icon: '✕', label: 'Expired' },
  unknown: { token: 'unknown', icon: '?', label: 'Unknown' },
});

/**
 * @typedef {{
 *   status?: string | null,
 *   label?: import('react').ReactNode,
 *   className?: string,
 *   testId?: string
 * }} StatusPillProps
 */

/**
 * Renders a payment status using the theme's color-vision-safe status tokens.
 * The status is always conveyed by an icon and a text label, never by color
 * alone. Unrecognized statuses fall back to the neutral `unknown` token.
 *
 * @param {StatusPillProps} props
 */
export const StatusPill = ({
  status,
  label,
  className,
  testId = 'status-pill',
}) => {
  const key = typeof status === 'string' ? status.trim().toLowerCase() : '';
  const entry = STATUS_PILL_TOKENS[key] || STATUS_PILL_TOKENS.unknown;
  const text = label ?? (key ? key.replace(/[_-]+/g, ' ') : entry.label);

  return (
    <span
      className={[
        'status-pill',
        `status-pill--${entry.token}`,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      data-status={entry.token}
      data-testid={testId}
    >
      <span className="status-pill__icon" aria-hidden="true">
        {entry.icon}
      </span>
      <span className="status-pill__label">{text}</span>
    </span>
  );
};

let stellarSdkPromise;
export const loadStellarSdk = () => {
  if (!stellarSdkPromise) {
    stellarSdkPromise = import('@stellar/stellar-sdk');
  }
  return stellarSdkPromise;
};

export const normalizeNameTag = (value) => {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }

  return trimmed.includes('*')
    ? trimmed
    : `${trimmed}*${DEFAULT_FEDERATION_DOMAIN}`;
};

/**
 * @typedef {{ address?: string, tag?: string, error?: string }} ResolveRecipientResult
 */

/**
 * @param {string} inputValue
 * @returns {Promise<ResolveRecipientResult>}
 */
export const resolveRecipient = async (inputValue) => {
  const trimmed = inputValue.trim();
  if (!trimmed) {
    return { error: 'Please enter a username or wallet address.' };
  }

  const { StrKey } = await loadStellarSdk();
  if (StrKey.isValidEd25519PublicKey(trimmed)) {
    return { address: trimmed };
  }

  const normalizedTag = normalizeNameTag(trimmed);
  return { tag: normalizedTag };
};

/**
 * Pulls a displayable message out of an API error body.
 *
 * Platform errors (`{ success: false, error: { code, message, details } }`) are
 * resolved through the central error catalog so views never surface raw server
 * messages or internals. Responses that do not come from the platform's error
 * handler (proxy/CDN pages, flat `error`/`detail`/`message` bodies) fall back to
 * the caller-provided message.
 *
 * @param {unknown} data
 * @param {string} fallback
 * @returns {string}
 */
export const apiErrorMessage = (data, fallback) => {
  const described = describeApiError(data, fallback);
  return described.message;
};

/**
 * Field-level validation issues, when the error carries them.
 *
 * @param {unknown} data
 * @returns {unknown[]}
 */
export const apiErrorDetails = (data) => getApiErrorDetails(data);

export const formatUsername = (value) => {
  if (!value) {
    return '';
  }

  return value.split('*')[0];
};

export const formatShortAddress = (value) => {
  if (!value) {
    return '';
  }

  if (value.length < 10) {
    return value;
  }

  return `${value.substring(0, 4)}...${value.substring(52)}`;
};

/**
 * @returns {[boolean, import('react').Dispatch<import('react').SetStateAction<boolean>>]}
 */
export const useNavState = () => {
  const [isNavOpen, setIsNavOpen] = useState(() => {
    const stored = sessionStorage.getItem(NAV_STORAGE_KEY);
    if (stored === 'true' || stored === 'false') {
      return stored === 'true';
    }

    return window.matchMedia('(min-width: 769px)').matches;
  });

  useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 768px)');
    /** @param {MediaQueryListEvent} event */
    const syncNav = (event) => {
      if (event.matches) {
        setIsNavOpen(false);
      }
    };

    if (mediaQuery.addEventListener) {
      mediaQuery.addEventListener('change', syncNav);
      return () => mediaQuery.removeEventListener('change', syncNav);
    }

    // @ts-expect-error - legacy MediaQueryList API for older browsers
    mediaQuery.addListener(syncNav);
    // @ts-expect-error - legacy MediaQueryList API for older browsers
    return () => mediaQuery.removeListener(syncNav);
  }, []);

  useEffect(() => {
    sessionStorage.setItem(NAV_STORAGE_KEY, String(isNavOpen));
  }, [isNavOpen]);

  return [isNavOpen, setIsNavOpen];
};

/**
 * @typedef {{
 *   menuRef: import('react').RefObject<HTMLDivElement | null>,
 *   isOpen: boolean,
 *   setIsOpen: import('react').Dispatch<import('react').SetStateAction<boolean>>
 * }} WalletMenuState
 */

/**
 * @returns {WalletMenuState}
 */
export const useWalletMenu = () => {
  const menuRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    /** @param {MouseEvent} event */
    const handleClickOutside = (event) => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        !menuRef.current.contains(event.target)
      ) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  return { menuRef, isOpen, setIsOpen };
};

// Initialize the multi-wallet kit with strictly V1 syntax
/** @type {import('@creit.tech/stellar-wallets-kit').StellarWalletsKit} */
export const walletKit = new StellarWalletsKit({
  network: WalletNetwork.TESTNET, 
  selectedWalletId: 'freighter',
  modules: [
    new FreighterModule(),
    new xBullModule(),
    new AlbedoModule(),
    new LobstrModule()
  ],
});