import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import Layout from './Layout';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const ACCOUNT_LABEL = 'Treasury Ops';
const FULL_ADDRESS = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TRUNCATED_ADDRESS = 'GABCDE…234567';

// Values that must never be rendered in the header summary.
const SENSITIVE_VALUES = [
  'secret-seed-phrase-value',
  'SXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  'test-api-key-placeholder',
  'Bearer test-token-placeholder',
];

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockUseAccountStatus = vi.fn();
const mockUseNetworkStatus = vi.fn();

vi.mock('../hooks/useAccountStatus', () => ({
  useAccountStatus: (...args: unknown[]) => mockUseAccountStatus(...args),
}));

vi.mock('../hooks/useNetworkStatus', () => ({
  useNetworkStatus: (...args: unknown[]) => mockUseNetworkStatus(...args),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function renderLayout() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Layout>
        <main>Dashboard content</main>
      </Layout>
    </MemoryRouter>,
  );
}

function setAccountState(overrides: Record<string, unknown> = {}) {
  mockUseAccountStatus.mockReturnValue({
    status: 'ready',
    label: ACCOUNT_LABEL,
    address: FULL_ADDRESS,
    isLoading: false,
    error: null,
    ...overrides,
  });
}

function setNetworkState(overrides: Record<string, unknown> = {}) {
  mockUseNetworkStatus.mockReturnValue({
    status: 'online',
    network: 'mainnet',
    latencyMs: 42,
    isLoading: false,
    error: null,
    ...overrides,
  });
}

function getHeaderSummary() {
  return screen.getByRole('region', { name: /account and network status/i });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Layout header status summary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setAccountState();
    setNetworkState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('normal state', () => {
    it('renders the account label and truncated address', () => {
      renderLayout();

      const summary = getHeaderSummary();
      expect(within(summary).getByText(ACCOUNT_LABEL)).toBeInTheDocument();
      expect(within(summary).getByText(TRUNCATED_ADDRESS)).toBeInTheDocument();
    });

    it('does not render the full address in the header summary', () => {
      renderLayout();

      const summary = getHeaderSummary();
      expect(within(summary).queryByText(FULL_ADDRESS)).not.toBeInTheDocument();
    });

    it('composes the network badge with network name and online status', () => {
      renderLayout();

      const summary = getHeaderSummary();
      const badge = within(summary).getByTestId('network-badge');
      expect(badge).toHaveTextContent(/mainnet/i);
      expect(badge).toHaveTextContent(/online/i);
    });

    it('exposes an accessible status summary region with a descriptive label', () => {
      renderLayout();

      const summary = getHeaderSummary();
      expect(summary).toHaveAttribute('aria-label', expect.stringMatching(/account and network status/i));
    });

    it('announces status changes politely via a live region', () => {
      renderLayout();

      const summary = getHeaderSummary();
      const liveRegion = within(summary).getByRole('status');
      expect(liveRegion).toHaveAttribute('aria-live', 'polite');
    });

    it('preserves the main content area alongside the header summary', () => {
      renderLayout();

      expect(screen.getByText('Dashboard content')).toBeInTheDocument();
      expect(getHeaderSummary()).toBeInTheDocument();
    });
  });

  describe('loading state', () => {
    it('shows a loading indicator for the account summary', () => {
      setAccountState({ status: 'loading', label: null, address: null, isLoading: true });
      renderLayout();

      const summary = getHeaderSummary();
      expect(within(summary).getByText(/loading account/i)).toBeInTheDocument();
      expect(within(summary).queryByText(ACCOUNT_LABEL)).not.toBeInTheDocument();
    });

    it('shows a loading indicator for the network badge', () => {
      setNetworkState({ status: 'loading', network: null, isLoading: true });
      renderLayout();

      const summary = getHeaderSummary();
      const badge = within(summary).getByTestId('network-badge');
      expect(badge).toHaveTextContent(/checking network/i);
    });

    it('does not render stale account data while loading', () => {
      setAccountState({ status: 'loading', label: null, address: null, isLoading: true });
      renderLayout();

      const summary = getHeaderSummary();
      expect(within(summary).queryByText(TRUNCATED_ADDRESS)).not.toBeInTheDocument();
    });
  });

  describe('offline state', () => {
    it('renders an offline network badge', () => {
      setNetworkState({ status: 'offline', network: 'mainnet', latencyMs: null });
      renderLayout();

      const summary = getHeaderSummary();
      const badge = within(summary).getByTestId('network-badge');
      expect(badge).toHaveTextContent(/offline/i);
    });

    it('keeps the account label visible while offline', () => {
      setNetworkState({ status: 'offline', network: 'mainnet', latencyMs: null });
      renderLayout();

      const summary = getHeaderSummary();
      expect(within(summary).getByText(ACCOUNT_LABEL)).toBeInTheDocument();
      expect(within(summary).getByText(TRUNCATED_ADDRESS)).toBeInTheDocument();
    });

    it('surfaces a recovery hint when offline', () => {
      setNetworkState({ status: 'offline', network: 'mainnet', latencyMs: null });
      renderLayout();

      const summary = getHeaderSummary();
      expect(within(summary).getByText(/reconnect|retry/i)).toBeInTheDocument();
    });
  });

  describe('degraded state', () => {
    it('renders a degraded network badge with the network name', () => {
      setNetworkState({ status: 'degraded', network: 'testnet', latencyMs: 1800 });
      renderLayout();

      const summary = getHeaderSummary();
      const badge = within(summary).getByTestId('network-badge');
      expect(badge).toHaveTextContent(/testnet/i);
      expect(badge).toHaveTextContent(/degraded/i);
    });

    it('shows a degraded account state without hiding the label', () => {
      setAccountState({ status: 'degraded', label: ACCOUNT_LABEL, address: FULL_ADDRESS });
      renderLayout();

      const summary = getHeaderSummary();
      expect(within(summary).getByText(ACCOUNT_LABEL)).toBeInTheDocument();
      expect(within(summary).getByText(/degraded/i)).toBeInTheDocument();
    });

    it('does not expose latency details as raw sensitive data', () => {
      setNetworkState({ status: 'degraded', network: 'testnet', latencyMs: 1800 });
      renderLayout();

      const summary = getHeaderSummary();
      expect(summary.textContent).not.toMatch(/1800/);
    });
  });

  describe('error state', () => {
    it('renders an actionable account error message', () => {
      setAccountState({
        status: 'error',
        label: null,
        address: null,
        error: 'Unable to load account details',
      });
      renderLayout();

      const summary = getHeaderSummary();
      expect(within(summary).getByText(/unable to load account details/i)).toBeInTheDocument();
    });

    it('renders an actionable network error message', () => {
      setNetworkState({
        status: 'error',
        network: null,
        error: 'Network status unavailable',
      });
      renderLayout();

      const summary = getHeaderSummary();
      expect(within(summary).getByText(/network status unavailable/i)).toBeInTheDocument();
    });

    it('offers a retry action when the account summary fails', async () => {
      const retry = vi.fn();
      setAccountState({
        status: 'error',
        label: null,
        address: null,
        error: 'Unable to load account details',
        retry,
      });
      renderLayout();

      const summary = getHeaderSummary();
      const retryButton = within(summary).getByRole('button', { name: /retry/i });
      await userEvent.click(retryButton);
      expect(retry).toHaveBeenCalledTimes(1);
    });

    it('does not render sensitive values in error messages', () => {
      setAccountState({
        status: 'error',
        label: null,
        address: null,
        error: `Failed with ${SENSITIVE_VALUES[0]}`,
      });
      renderLayout();

      const summary = getHeaderSummary();
      for (const value of SENSITIVE_VALUES) {
        expect(summary.textContent).not.toContain(value);
      }
    });
  });

  describe('sensitive data protection', () => {
    it('never renders sensitive values in the header summary', () => {
      setAccountState({
        status: 'ready',
        label: ACCOUNT_LABEL,
        address: FULL_ADDRESS,
        secret: SENSITIVE_VALUES[0],
        apiKey: SENSITIVE_VALUES[2],
        token: SENSITIVE_VALUES[3],
      });
      setNetworkState({
        status: 'online',
        network: 'mainnet',
        latencyMs: 42,
        authHeader: SENSITIVE_VALUES[3],
      });
      renderLayout();

      const summary = getHeaderSummary();
      for (const value of SENSITIVE_VALUES) {
        expect(summary.textContent).not.toContain(value);
      }
    });

    it('never renders the full account address', () => {
      renderLayout();

      const summary = getHeaderSummary();
      expect(summary.textContent).not.toContain(FULL_ADDRESS);
    });
  });

  describe('responsive accessibility', () => {
    it('keeps the status summary accessible on mobile viewports', () => {
      window.innerWidth = 375;
      window.dispatchEvent(new Event('resize'));
      renderLayout();

      const summary = getHeaderSummary();
      expect(summary).toBeVisible();
      expect(within(summary).getByText(ACCOUNT_LABEL)).toBeVisible();
      expect(within(summary).getByTestId('network-badge')).toBeVisible();
    });

    it('keeps the status summary accessible on desktop viewports', () => {
      window.innerWidth = 1440;
      window.dispatchEvent(new Event('resize'));
      renderLayout();

      const summary = getHeaderSummary();
      expect(summary).toBeVisible();
      expect(within(summary).getByText(ACCOUNT_LABEL)).toBeVisible();
      expect(within(summary).getByTestId('network-badge')).toBeVisible();
    });

    it('exposes the account label and truncated address to assistive technology', () => {
      renderLayout();

      const summary = getHeaderSummary();
      expect(within(summary).getByText(ACCOUNT_LABEL)).toBeInTheDocument();
      expect(within(summary).getByText(TRUNCATED_ADDRESS)).toBeInTheDocument();
    });
  });
});