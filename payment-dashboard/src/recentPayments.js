/**
 * recentPayments.js
 *
 * Client-side recent-payment tracking for the duplicate-payment warning UI.
 *
 * Advisory only. The idempotency key and payment coordination channel remain
 * the sole source of truth for actual duplicate prevention on the backend.
 * This module records completed payments in localStorage so the UI can warn
 * the user before they submit a payment that looks identical to a recent one.
 *
 * Storage layout
 * --------------
 * Key:   `stellar-tags:recent-payments`
 * Value: JSON object keyed by `${accountId}::${networkId}`, each value being
 *        an array of entries: `{ recipient, recipientLabel, amount, sentAt }`.
 *
 *   - `recipient`      – the raw display identifier used to send (nameTag.trim()).
 *                        Matching is performed on this exact string, so the same
 *                        address entered differently ("alice" vs "alice*localhost")
 *                        is treated as a different entry. This is a known
 *                        limitation documented as an intentional trade-off.
 *   - `recipientLabel` – same as `recipient` for display in the warning message.
 *   - `amount`         – canonical decimal string (via normalizeCanonical).
 *   - `sentAt`         – Unix timestamp in milliseconds.
 *
 * Both functions accept an optional `now` parameter (defaults to `Date.now()`)
 * to make them deterministically testable.
 */

/** @type {string} localStorage key prefix matching the project convention. */
export const RECENT_PAYMENTS_KEY = 'stellar-tags:recent-payments';

/** Warning window: 10 minutes. Entries within this window trigger the warning. */
export const RECENT_PAYMENTS_WINDOW_MS = 10 * 60 * 1000;

/** Storage TTL: 24 hours. Entries older than this are pruned on write. */
export const RECENT_PAYMENTS_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * @typedef {{ recipient: string, recipientLabel: string, amount: string, sentAt: number }} RecentPaymentEntry
 */

/**
 * Build the per-account storage key from an accountId and networkId pair.
 *
 * @param {string} accountId
 * @param {string} networkId
 * @returns {string}
 */
function bucketKey(accountId, networkId) {
  return `${accountId}::${networkId}`;
}

/**
 * Read the full recent-payments map from localStorage.
 * Returns an empty object on any read or parse failure.
 *
 * @returns {Record<string, RecentPaymentEntry[]>}
 */
function readStorage() {
  try {
    const raw = window.localStorage.getItem(RECENT_PAYMENTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return parsed;
  } catch {
    return {};
  }
}

/**
 * Persist the full recent-payments map to localStorage.
 * Silently ignores write failures (e.g. storage full, private mode).
 *
 * @param {Record<string, RecentPaymentEntry[]>} data
 */
function writeStorage(data) {
  try {
    window.localStorage.setItem(RECENT_PAYMENTS_KEY, JSON.stringify(data));
  } catch {
    // Ignore: the warning simply won't fire for the current session.
  }
}

/**
 * Record a completed payment so the duplicate-payment warning can fire if the
 * same recipient and amount are submitted within the warning window.
 *
 * Entries older than `RECENT_PAYMENTS_TTL_MS` are pruned on every write so
 * the storage footprint stays bounded.
 *
 * @param {string} accountId   - The sender's public key.
 * @param {string} networkId   - The active network passphrase.
 * @param {{ recipient: string, recipientLabel: string, amount: string }} payment
 * @param {number} [now]       - Current timestamp in ms (defaults to Date.now()).
 */
export function recordRecentPayment(accountId, networkId, { recipient, recipientLabel, amount }, now = Date.now()) {
  if (!accountId || !networkId) return;

  const data = readStorage();
  const key = bucketKey(accountId, networkId);
  const entries = Array.isArray(data[key]) ? data[key] : [];

  // Prune entries that have aged out of the 24-hour storage window.
  const cutoff = now - RECENT_PAYMENTS_TTL_MS;
  const pruned = entries.filter((entry) => entry.sentAt > cutoff);

  pruned.push({ recipient, recipientLabel, amount, sentAt: now });

  data[key] = pruned;
  writeStorage(data);
}

/**
 * Find the most recent payment that matches the given recipient and amount
 * within `windowMs` (default: `RECENT_PAYMENTS_WINDOW_MS`).
 *
 * Matching is performed on the exact `recipient` string and the exact
 * canonical `amount` string — both compared without any normalization beyond
 * what was applied at record time. If the caller normalizes before passing,
 * matching is canonical; if not, it is exact-string.
 *
 * Returns the most recent matching entry, or `null` when no match is found.
 *
 * @param {string} accountId
 * @param {string} networkId
 * @param {{ recipient: string, amount: string }} lookup
 * @param {number} [windowMs]  - Look-back window in ms (defaults to 10 min).
 * @param {number} [now]       - Current timestamp in ms (defaults to Date.now()).
 * @returns {RecentPaymentEntry | null}
 */
export function findDuplicatePayment(
  accountId,
  networkId,
  { recipient, amount },
  windowMs = RECENT_PAYMENTS_WINDOW_MS,
  now = Date.now(),
) {
  if (!accountId || !networkId) return null;

  const data = readStorage();
  const key = bucketKey(accountId, networkId);
  const entries = Array.isArray(data[key]) ? data[key] : [];

  const cutoff = now - windowMs;

  // Collect all entries within the window that match both fields, then
  // return the most recent one (highest sentAt).
  const matches = entries.filter(
    (entry) =>
      entry.sentAt > cutoff &&
      entry.recipient === recipient &&
      entry.amount === amount,
  );

  if (matches.length === 0) return null;

  // Most recent first.
  return matches.reduce((best, entry) => (entry.sentAt > best.sentAt ? entry : best));
}
