// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RECENT_PAYMENTS_KEY,
  RECENT_PAYMENTS_WINDOW_MS,
  RECENT_PAYMENTS_TTL_MS,
  recordRecentPayment,
  findDuplicatePayment,
} from './recentPayments';

const ACCOUNT_A = 'GABC1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF1234567890AB';
const ACCOUNT_B = 'GBOB1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF1234567890AB';
const NETWORK_T = 'Test SDF Network ; September 2015';
const NETWORK_M = 'Public Global Stellar Network ; September 2015';

/** Convenience – read the raw storage bucket for a given account + network. */
const readBucket = (accountId, networkId) => {
  const raw = window.localStorage.getItem(RECENT_PAYMENTS_KEY);
  if (!raw) return [];
  const data = JSON.parse(raw);
  return data[`${accountId}::${networkId}`] ?? [];
};

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

// ─── recordRecentPayment ──────────────────────────────────────────────────────

describe('recordRecentPayment', () => {
  it('stores an entry in localStorage under the correct bucket', () => {
    const now = Date.now();
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '10' },
      now,
    );

    const bucket = readBucket(ACCOUNT_A, NETWORK_T);
    expect(bucket).toHaveLength(1);
    expect(bucket[0]).toMatchObject({
      recipient: 'alice*localhost',
      recipientLabel: 'alice*localhost',
      amount: '10',
      sentAt: now,
    });
  });

  it('appends a second entry without replacing the first', () => {
    const t1 = Date.now() - 1000;
    const t2 = Date.now();
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '5' },
      t1,
    );
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'bob*localhost', recipientLabel: 'bob*localhost', amount: '20' },
      t2,
    );

    const bucket = readBucket(ACCOUNT_A, NETWORK_T);
    expect(bucket).toHaveLength(2);
    expect(bucket[0].recipient).toBe('alice*localhost');
    expect(bucket[1].recipient).toBe('bob*localhost');
  });

  it('prunes entries older than the 24-hour TTL on write', () => {
    const ancient = Date.now() - RECENT_PAYMENTS_TTL_MS - 1;
    const recent = Date.now();

    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'old*localhost', recipientLabel: 'old*localhost', amount: '1' },
      ancient,
    );
    // Write a fresh entry at `recent`; the ancient one should be pruned.
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'new*localhost', recipientLabel: 'new*localhost', amount: '2' },
      recent,
    );

    const bucket = readBucket(ACCOUNT_A, NETWORK_T);
    expect(bucket).toHaveLength(1);
    expect(bucket[0].recipient).toBe('new*localhost');
  });

  it('keeps entries that are exactly at the TTL boundary (not yet expired)', () => {
    const now = Date.now();
    // Exactly at TTL — should NOT be pruned (> cutoff, not >=).
    const boundary = now - RECENT_PAYMENTS_TTL_MS + 1;

    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'boundary*localhost', recipientLabel: 'boundary*localhost', amount: '3' },
      boundary,
    );
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'fresh*localhost', recipientLabel: 'fresh*localhost', amount: '4' },
      now,
    );

    const bucket = readBucket(ACCOUNT_A, NETWORK_T);
    expect(bucket).toHaveLength(2);
  });

  it('does not crash when localStorage is unavailable', () => {
    const getItem = vi.spyOn(window.localStorage.__proto__, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    const setItem = vi.spyOn(window.localStorage.__proto__, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });

    expect(() =>
      recordRecentPayment(
        ACCOUNT_A,
        NETWORK_T,
        { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '5' },
      ),
    ).not.toThrow();

    getItem.mockRestore();
    setItem.mockRestore();
  });

  it('silently ignores calls with missing accountId or networkId', () => {
    recordRecentPayment('', NETWORK_T, {
      recipient: 'alice',
      recipientLabel: 'alice',
      amount: '1',
    });
    recordRecentPayment(ACCOUNT_A, '', {
      recipient: 'alice',
      recipientLabel: 'alice',
      amount: '1',
    });

    const raw = window.localStorage.getItem(RECENT_PAYMENTS_KEY);
    expect(raw).toBeNull();
  });
});

// ─── findDuplicatePayment ─────────────────────────────────────────────────────

describe('findDuplicatePayment', () => {
  it('returns null when no entries exist', () => {
    const result = findDuplicatePayment(ACCOUNT_A, NETWORK_T, {
      recipient: 'alice*localhost',
      amount: '10',
    });
    expect(result).toBeNull();
  });

  it('returns null when the entry is outside the warning window', () => {
    const old = Date.now() - RECENT_PAYMENTS_WINDOW_MS - 1;
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '10' },
      old,
    );

    const result = findDuplicatePayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', amount: '10' },
      RECENT_PAYMENTS_WINDOW_MS,
      Date.now(),
    );
    expect(result).toBeNull();
  });

  it('returns null when the recipient does not match', () => {
    const now = Date.now();
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '10' },
      now - 1000,
    );

    const result = findDuplicatePayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'bob*localhost', amount: '10' },
      RECENT_PAYMENTS_WINDOW_MS,
      now,
    );
    expect(result).toBeNull();
  });

  it('returns null when the amount does not match', () => {
    const now = Date.now();
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '10' },
      now - 1000,
    );

    const result = findDuplicatePayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', amount: '99' },
      RECENT_PAYMENTS_WINDOW_MS,
      now,
    );
    expect(result).toBeNull();
  });

  it('returns the matching entry when recipient AND amount match within the window', () => {
    const now = Date.now();
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '10' },
      now - 5000,
    );

    const result = findDuplicatePayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', amount: '10' },
      RECENT_PAYMENTS_WINDOW_MS,
      now,
    );
    expect(result).not.toBeNull();
    expect(result.recipient).toBe('alice*localhost');
    expect(result.amount).toBe('10');
  });

  it('returns the most recent matching entry when multiple entries exist', () => {
    const now = Date.now();
    const older = now - 4 * 60 * 1000; // 4 min ago
    const newer = now - 2 * 60 * 1000; // 2 min ago

    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '10' },
      older,
    );
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '10' },
      newer,
    );

    const result = findDuplicatePayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', amount: '10' },
      RECENT_PAYMENTS_WINDOW_MS,
      now,
    );
    expect(result).not.toBeNull();
    expect(result.sentAt).toBe(newer);
  });

  it('returns null for a matching entry exactly at the window boundary (expired)', () => {
    const now = Date.now();
    // sentAt is exactly at the boundary: now - windowMs, which is NOT > cutoff.
    const boundary = now - RECENT_PAYMENTS_WINDOW_MS;

    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '10' },
      boundary,
    );

    const result = findDuplicatePayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', amount: '10' },
      RECENT_PAYMENTS_WINDOW_MS,
      now,
    );
    expect(result).toBeNull();
  });

  it('returns null for a custom shorter window even when the entry is in the default window', () => {
    const now = Date.now();
    // 8 minutes ago: within the 10-min default window, outside a 5-min custom window.
    const sentAt = now - 8 * 60 * 1000;

    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '10' },
      sentAt,
    );

    const result = findDuplicatePayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', amount: '10' },
      5 * 60 * 1000, // 5-minute custom window
      now,
    );
    expect(result).toBeNull();
  });

  it('returns null when accountId or networkId are missing', () => {
    expect(
      findDuplicatePayment('', NETWORK_T, { recipient: 'alice', amount: '1' }),
    ).toBeNull();
    expect(
      findDuplicatePayment(ACCOUNT_A, '', { recipient: 'alice', amount: '1' }),
    ).toBeNull();
  });

  it('isolates entries by accountId — one account does not match another', () => {
    const now = Date.now();
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '10' },
      now - 1000,
    );

    // ACCOUNT_B should not see ACCOUNT_A's entries.
    const result = findDuplicatePayment(
      ACCOUNT_B,
      NETWORK_T,
      { recipient: 'alice*localhost', amount: '10' },
      RECENT_PAYMENTS_WINDOW_MS,
      now,
    );
    expect(result).toBeNull();
  });

  it('isolates entries by networkId — testnet entries do not match mainnet lookups', () => {
    const now = Date.now();
    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '10' },
      now - 1000,
    );

    const result = findDuplicatePayment(
      ACCOUNT_A,
      NETWORK_M,
      { recipient: 'alice*localhost', amount: '10' },
      RECENT_PAYMENTS_WINDOW_MS,
      now,
    );
    expect(result).toBeNull();
  });

  it('returns null when localStorage throws on read', () => {
    const getItem = vi.spyOn(window.localStorage.__proto__, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });

    expect(() =>
      findDuplicatePayment(ACCOUNT_A, NETWORK_T, { recipient: 'alice', amount: '1' }),
    ).not.toThrow();

    const result = findDuplicatePayment(ACCOUNT_A, NETWORK_T, {
      recipient: 'alice',
      amount: '1',
    });
    expect(result).toBeNull();

    getItem.mockRestore();
  });

  it('returns null when storage contains malformed JSON', () => {
    window.localStorage.setItem(RECENT_PAYMENTS_KEY, '{bad json');

    const result = findDuplicatePayment(ACCOUNT_A, NETWORK_T, {
      recipient: 'alice',
      amount: '1',
    });
    expect(result).toBeNull();
  });
});

// ─── minutesAgo helper (integration-level) ───────────────────────────────────

describe('findDuplicatePayment – minutesAgo calculation for warning text', () => {
  it('the caller can derive minutesAgo from sentAt correctly', () => {
    const now = Date.now();
    const sentAt = now - 3 * 60 * 1000; // 3 minutes ago

    recordRecentPayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', recipientLabel: 'alice*localhost', amount: '5' },
      sentAt,
    );

    const match = findDuplicatePayment(
      ACCOUNT_A,
      NETWORK_T,
      { recipient: 'alice*localhost', amount: '5' },
      RECENT_PAYMENTS_WINDOW_MS,
      now,
    );

    expect(match).not.toBeNull();
    const minutesAgo = Math.floor((now - match.sentAt) / 60000);
    expect(minutesAgo).toBe(3);
  });
});
