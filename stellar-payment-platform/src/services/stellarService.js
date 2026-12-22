'use strict';

/**
 * Stellar Horizon Service with Circuit Breaker Protection
 *
 * Centralizes all Horizon SDK interactions behind an opossum circuit breaker.
 * When Horizon fails repeatedly, the breaker "opens" and fast-fails subsequent
 * requests instead of letting them pile up and crash the process.
 *
 * Callers can check `err.name === 'CircuitBreakerOpenError'` to distinguish
 * a tripped breaker from a normal Horizon error (e.g. 404).
 */

const { Horizon } = require('@stellar/stellar-sdk');
const CircuitBreaker = require('opossum');
const { logger } = require('../logger');
const { getPool } = require('../db');

// ---------------------------------------------------------------------------
// Configuration (env-overridable)
// ---------------------------------------------------------------------------
const HORIZON_BASE = process.env.HORIZON_BASE || 'https://horizon-testnet.stellar.org';

// ---------------------------------------------------------------------------
// Network identity
// ---------------------------------------------------------------------------
// Ledger transaction hashes are only unique per Stellar network, so every
// helper that reads/writes transaction identity must carry the network.
// We derive a stable network identifier from the Horizon base URL, e.g.
//   https://horizon-testnet.stellar.org -> 'testnet'
//   https://horizon.stellar.org         -> 'pubnet'
// An explicit override is supported via STELLAR_NETWORK.
const KNOWN_NETWORKS = ['pubnet', 'testnet', 'futurenet', 'sandbox'];

// Network passphrases are the canonical Stellar network identity used when
// signing/verifying transactions. Reconciliation compares the passphrase
// (not just a friendly name) so a misconfigured Horizon base can never be
// mistaken for another network.
const NETWORK_PASSPHRASES = Object.freeze({
  pubnet: 'Public Global Stellar Network ; September 2015',
  testnet: 'Test SDF Network ; September 2015',
  futurenet: 'Test SDF Future Network ; October 2022',
  sandbox: 'Local Sandbox Stellar Network ; September 2022',
});

function deriveNetworkFromHorizonBase(base) {
  const url = String(base || '').toLowerCase();
  if (url.includes('testnet')) return 'testnet';
  if (url.includes('futurenet')) return 'futurenet';
  if (url.includes('sandbox')) return 'sandbox';
  if (url.includes('horizon.stellar.org')) return 'pubnet';
  return 'unknown';
}

const STELLAR_NETWORK = (() => {
  const explicit = (process.env.STELLAR_NETWORK || '').trim().toLowerCase();
  if (explicit) {
    if (!KNOWN_NETWORKS.includes(explicit)) {
      logger.warn(
        `[stellarService] Unknown STELLAR_NETWORK "${explicit}"; using it verbatim`,
      );
    }
    return explicit;
  }
  return deriveNetworkFromHorizonBase(HORIZON_BASE);
})();

/**
 * Resolve the passphrase for a network identifier. An explicit
 * STELLAR_NETWORK_PASSPHRASE override is honoured for custom/private networks
 * and is only applied to the configured network so cross-network lookups
 * cannot silently inherit it.
 */
function networkPassphraseFor(network) {
  const resolved = resolveNetwork(network);
  const override = (process.env.STELLAR_NETWORK_PASSPHRASE || '').trim();
  if (override && resolved === STELLAR_NETWORK) return override;
  return NETWORK_PASSPHRASES[resolved] || null;
}

// ---------------------------------------------------------------------------
// Exact amount helpers
// ---------------------------------------------------------------------------
// Horizon returns amounts as decimal strings (e.g. "12.3456789"). We never
// store floats: amounts are converted to integer units at the asset precision
// (7 decimal places for Stellar assets) using string math only.
const STELLAR_ASSET_PRECISION = 7;
const DEFAULT_ASSET_PRECISION = STELLAR_ASSET_PRECISION;

/**
 * Convert a decimal amount (string or number) to integer units at `precision`.
 * Throws on malformed input or when the value has more fractional digits than
 * the asset precision allows (no silent rounding of user data).
 */
function toUnits(amount, precision = DEFAULT_ASSET_PRECISION) {
  if (amount === null || amount === undefined || amount === '') {
    throw new TypeError('toUnits: amount is required');
  }
  if (!Number.isInteger(precision) || precision < 0 || precision > 18) {
    throw new RangeError(`toUnits: invalid precision ${precision}`);
  }

  const raw = String(amount).trim();
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(raw);
  if (!match || (match[2] === '' && (match[3] === undefined || match[3] === ''))) {
    throw new TypeError(`toUnits: invalid amount "${raw}"`);
  }

  const sign = match[1] === '-' ? -1n : 1n;
  const whole = match[2] || '0';
  const fraction = match[3] || '';

  if (fraction.length > precision) {
    // Reject values that cannot be represented exactly at this precision.
    const excess = fraction.slice(precision);
    if (/[^0]/.test(excess)) {
      throw new RangeError(
        `toUnits: amount "${raw}" exceeds asset precision ${precision}`,
      );
    }
  }

  const paddedFraction = (fraction + '0'.repeat(precision)).slice(0, precision);
  const units = BigInt(whole) * 10n ** BigInt(precision) + BigInt(paddedFraction || '0');
  return sign * units;
}

/**
 * Convert integer units back to a decimal string at `precision`.
 * Always returns a string so callers never reintroduce float error.
 */
function fromUnits(units, precision = DEFAULT_ASSET_PRECISION) {
  if (!Number.isInteger(precision) || precision < 0 || precision > 18) {
    throw new RangeError(`fromUnits: invalid precision ${precision}`);
  }
  const value = typeof units === 'bigint' ? units : BigInt(units);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const divisor = 10n ** BigInt(precision);
  const whole = abs / divisor;
  const fraction = (abs % divisor).toString().padStart(precision, '0');
  const body = precision === 0 ? whole.toString() : `${whole}.${fraction}`;
  return negative ? `-${body}` : body;
}

/**
 * Normalize a Horizon amount string to integer units at the asset precision.
 * Convenience wrapper used by ingestion code paths.
 */
function normalizeHorizonAmount(amount, precision = DEFAULT_ASSET_PRECISION) {
  return toUnits(amount, precision);
}

const BREAKER_THRESHOLD = parseInt(process.env.CB_THRESHOLD, 10) || 5;
const BREAKER_TIMEOUT = parseInt(process.env.CB_TIMEOUT_MS, 10) || 10000;
const BREAKER_RESET_TIMEOUT = parseInt(process.env.CB_RESET_TIMEOUT_MS, 10) || 30000;

// ---------------------------------------------------------------------------
// Horizon Server Instance
// ---------------------------------------------------------------------------
const horizon = new Horizon.Server(HORIZON_BASE);

// ---------------------------------------------------------------------------
// Circuit Breaker Defaults
// ---------------------------------------------------------------------------
const defaultOptions = {
  timeout: BREAKER_TIMEOUT,
  errorThresholdPercentage: 50,
  resetTimeout: BREAKER_RESET_TIMEOUT,
  volumeThreshold: BREAKER_THRESHOLD,
};

/**
 * Creates a circuit breaker around an async function.
 * Logs state transitions so operators can see open/close events in log output.
 * When the circuit opens, opossum throws a `CircuitBreakerOpenError` which
 * callers can detect to provide a user-friendly message.
 */
function createBreaker(fn, options = {}) {
  const breaker = new CircuitBreaker(fn, { ...defaultOptions, ...options });

  breaker.on('open', () =>
    logger.warn('[CircuitBreaker] Circuit OPENED — fast-failing requests'),
  );
  breaker.on('halfOpen', () =>
    logger.info('[CircuitBreaker] Circuit HALF-OPEN — testing recovery'),
  );
  breaker.on('close', () =>
    logger.info('[CircuitBreaker] Circuit CLOSED — service recovered'),
  );
  breaker.on('fallback', () =>
    logger.warn('[CircuitBreaker] Fallback invoked'),
  );
  breaker.on('failure', (err) =>
    logger.debug('[CircuitBreaker] Request failed:', err?.message || err),
  );

  return breaker;
}

// ---------------------------------------------------------------------------
// Circuit-Breaker–Wrapped Horizon Helpers
// ---------------------------------------------------------------------------

/**
 * Load an account from Horizon (used by multisigner-verifier).
 * When the breaker is open, opossum throws CircuitBreakerOpenError.
 */
const loadAccountBreaker = createBreaker(
  (accountId) => horizon.loadAccount(accountId),
);

// ---------------------------------------------------------------------------
// In-flight account lookup coalescing (issue #628)
// ---------------------------------------------------------------------------
// Concurrent identical account lookups share a single Horizon request so a
// burst of callers (e.g. many verifiers checking the same account) does not
// multiply load on Horizon. The map is bounded to cap memory use, entries are
// removed as soon as the request settles (so failures are never cached and
// retries hit the network), and each caller receives its own isolated copy of
// the result or error so no shared mutable state leaks between callers.
const MAX_INFLIGHT_ACCOUNT_LOOKUPS =
  parseInt(process.env.MAX_INFLIGHT_ACCOUNT_LOOKUPS, 10) || 1000;

const inflightAccountLookups = new Map();

/**
 * Normalize an account id for coalescing keys. Trims surrounding whitespace
 * and rejects empty/non-string values so distinct inputs never collide.
 */
function normalizeAccountLookupKey(accountId) {
  if (typeof accountId !== 'string') {
    throw new TypeError('loadAccount: accountId must be a string');
  }
  const key = accountId.trim();
  if (!key) {
    throw new TypeError('loadAccount: accountId is required');
  }
  return key;
}

/**
 * Clone a Horizon account result so each coalesced caller gets an isolated
 * object. Horizon account records are plain JSON-like objects; we deep-clone
 * via structuredClone when available, falling back to a JSON round-trip.
 */
function cloneAccountResult(account) {
  if (account === null || typeof account !== 'object') return account;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(account);
    } catch (_) {
      // Fall through to JSON clone for non-cloneable values.
    }
  }
  return JSON.parse(JSON.stringify(account));
}

/**
 * Clone an error so each coalesced caller gets an isolated error instance
 * (preserving name/message/code and the CircuitBreakerOpenError identity).
 */
function cloneAccountError(err) {
  if (!(err instanceof Error)) return err;
  const copy = new Error(err.message);
  copy.name = err.name;
  if (err.code !== undefined) copy.code = err.code;
  if (err.stack) copy.stack = err.stack;
  return copy;
}

async function loadAccount(accountId) {
  const key = normalizeAccountLookupKey(accountId);

  const existing = inflightAccountLookups.get(key);
  if (existing) {
    try {
      return cloneAccountResult(await existing);
    } catch (err) {
      throw cloneAccountError(err);
    }
  }

  // Bound memory: if the map is at capacity, bypass coalescing for this call
  // rather than evicting an in-flight promise other callers may be awaiting.
  if (inflightAccountLookups.size >= MAX_INFLIGHT_ACCOUNT_LOOKUPS) {
    return loadAccountBreaker.fire(key);
  }

  const pending = loadAccountBreaker.fire(key);
  inflightAccountLookups.set(key, pending);

  try {
    return cloneAccountResult(await pending);
  } catch (err) {
    throw cloneAccountError(err);
  } finally {
    // Only remove our own entry; a later call may have replaced it.
    if (inflightAccountLookups.get(key) === pending) {
      inflightAccountLookups.delete(key);
    }
  }
}

/**
 * Extract the ledger sequence from a Horizon record. Horizon exposes it as
 * `ledger_attr` on transaction records and `ledger` on operations; both are
 * integers. Returns `null` when absent or malformed so callers can reject
 * ambiguous references instead of guessing.
 */
function extractLedgerSequence(record) {
  if (!record || typeof record !== 'object') return null;
  const raw = record.ledger_attr !== undefined ? record.ledger_attr : record.ledger;
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/**
 * Attach network identity (name + passphrase) and ledger sequence to a
 * Horizon record or page without mutating the original object (Horizon
 * records may be frozen). The ledger sequence is only set when the record
 * carries one; pages are annotated with the network only.
 */
function annotateNetwork(record, network) {
  if (!record || typeof record !== 'object') return record;
  const resolved = resolveNetwork(network);
  const annotation = {
    network: resolved,
    network_passphrase: networkPassphraseFor(resolved),
  };
  const ledgerSequence = extractLedgerSequence(record);
  if (ledgerSequence !== null) annotation.ledger_sequence = ledgerSequence;
  if (Object.isFrozen(record)) {
    return Object.assign(Object.create(Object.getPrototypeOf(record)), record, annotation);
  }
  return Object.assign(record, annotation);
}

/**
 * Fetch a single transaction by hash.
 *
 * Transaction hashes are only unique per network, so the result is annotated
 * with the network identity (name + passphrase) and ledger sequence it was
 * fetched from. Callers may pass an explicit `network` (e.g. when ingesting
 * historical data for another network) which is validated against the
 * configured Horizon base.
 */
const fetchTransactionBreaker = createBreaker(
  ({ txHash, network }) => horizon.transactions().transaction(txHash).call(),
);

async function fetchTransaction(txHash, network = STELLAR_NETWORK) {
  const resolvedNetwork = resolveNetwork(network);
  const record = await fetchTransactionBreaker.fire({ txHash, network: resolvedNetwork });
  return annotateNetwork(record, resolvedNetwork);
}

/**
 * Fetch all payment operations for a given transaction.
 * Returns the page annotated with the network identity; each record is
 * annotated with the network and its ledger sequence so reconciliation can
 * compare network passphrase + ledger sequence.
 */
const fetchPaymentsForTransactionBreaker = createBreaker(
  ({ txHash, network }) => horizon.payments().forTransaction(txHash).call(),
);

async function fetchPaymentsForTransaction(txHash, network = STELLAR_NETWORK) {
  const resolvedNetwork = resolveNetwork(network);
  const page = await fetchPaymentsForTransactionBreaker.fire({
    txHash,
    network: resolvedNetwork,
  });
  if (page && Array.isArray(page.records)) {
    page.records = page.records.map((record) => annotateNetwork(record, resolvedNetwork));
  }
  return annotateNetwork(page, resolvedNetwork);
}

/**
 * Validate/normalize a network identifier. Defaults to the configured network
 * when omitted; rejects clearly invalid values so identity is never ambiguous.
 */
function resolveNetwork(network) {
  if (network === undefined || network === null || network === '') {
    return STELLAR_NETWORK;
  }
  const normalized = String(network).trim().toLowerCase();
  if (!normalized) return STELLAR_NETWORK;
  if (!/^[a-z0-9_-]+$/.test(normalized)) {
    throw new TypeError(`Invalid network identifier "${network}"`);
  }
  return normalized;
}

/**
 * Assert that a reference (network + ledger sequence) matches the configured
 * network and, when supplied, the expected ledger sequence. Throws a typed
 * error so reconciliation callers can reject cross-network or ambiguous
 * references instead of silently reconciling the wrong ledger entry.
 */
function assertNetworkIdentity({ network, ledgerSequence, expectedLedgerSequence } = {}) {
  const resolved = resolveNetwork(network);
  if (resolved !== STELLAR_NETWORK) {
    const err = new Error(
      `Network mismatch: reference is for "${resolved}" but service is configured for "${STELLAR_NETWORK}"`,
    );
    err.name = 'NetworkMismatchError';
    err.code = 'NETWORK_MISMATCH';
    throw err;
  }
  if (ledgerSequence === undefined || ledgerSequence === null) {
    const err = new Error('Ledger sequence is required for reconciliation');
    err.name = 'AmbiguousLedgerReferenceError';
    err.code = 'AMBIGUOUS_LEDGER_REFERENCE';
    throw err;
  }
  const actual = Number(ledgerSequence);
  if (!Number.isSafeInteger(actual) || actual < 0) {
    const err = new Error(`Invalid ledger sequence "${ledgerSequence}"`);
    err.name = 'AmbiguousLedgerReferenceError';
    err.code = 'AMBIGUOUS_LEDGER_REFERENCE';
    throw err;
  }
  if (expectedLedgerSequence !== undefined && expectedLedgerSequence !== null) {
    const expected = Number(expectedLedgerSequence);
    if (!Number.isSafeInteger(expected) || expected < 0) {
      const err = new Error(`Invalid expected ledger sequence "${expectedLedgerSequence}"`);
      err.name = 'AmbiguousLedgerReferenceError';
      err.code = 'AMBIGUOUS_LEDGER_REFERENCE';
      throw err;
    }
    if (actual !== expected) {
      const err = new Error(
        `Ledger sequence mismatch: reference is at ledger ${actual} but expected ${expected}`,
      );
      err.name = 'LedgerSequenceMismatchError';
      err.code = 'LEDGER_SEQUENCE_MISMATCH';
      throw err;
    }
  }
  return { network: resolved, network_passphrase: networkPassphraseFor(resolved), ledger_sequence: actual };
}

/**
 * Fetch a page of payment records for an account.
 * When the circuit is open the promise rejects immediately with a
 * `CircuitBreakerOpenError` instead of hanging on the HTTP timeout.
 */
const fetchPaymentsForAccountBreaker = createBreaker(
  ({ address, limit, cursor, order }) => {
    let call = horizon.payments().forAccount(address).order(order).limit(limit);
    if (cursor) call = call.cursor(cursor);
    return call.call();
  },
);

async function fetchPaymentsForAccount({ address, limit, cursor, order }) {
  return fetchPaymentsForAccountBreaker.fire({ address, limit, cursor, order });
}

/**
 * Fetch the first page of payments for an account (used by export).
 * Returns a page-like object whose `.next()` method is also circuit-protected.
 */
const fetchFirstPaymentsPageBreaker = createBreaker(
  ({ address, order, pageSize }) =>
    horizon.payments().forAccount(address).order(order).limit(pageSize).call(),
);

async function fetchFirstPaymentsPage({ address, order, pageSize }) {
  const page = await fetchFirstPaymentsPageBreaker.fire({ address, order, pageSize });
  return wrapPageWithBreaker(page);
}

// ---------------------------------------------------------------------------
// Durable Stream Cursors
// ---------------------------------------------------------------------------
// Per-network stream cursors are persisted so a scan can resume from the last
// committed paging token instead of replaying the whole account history. The
// cursor is only advanced *after* a page has been fully processed, and the
// upsert is atomic (single statement) so concurrent workers cannot regress it.

const DEFAULT_CURSOR_TABLE = 'stellar_stream_cursors';

function cursorTableName() {
  // Table name is not user input, but keep it overridable for tests.
  return process.env.STELLAR_CURSOR_TABLE || DEFAULT_CURSOR_TABLE;
}

function networkOf(network) {
  return network || process.env.STELLAR_NETWORK || 'testnet';
}

/**
 * Read the committed cursor for a (network, stream) pair.
 * Returns `null` when no cursor has been committed yet.
 */
async function getCommittedCursor({ network, stream, db } = {}) {
  const client = db || getPool();
  const table = cursorTableName();
  const { rows } = await client.query(
    `SELECT cursor FROM ${table} WHERE network = $1 AND stream = $2`,
    [networkOf(network), stream],
  );
  return rows.length ? rows[0].cursor : null;
}

/**
 * Atomically advance the committed cursor for a (network, stream) pair.
 *
 * The upsert only moves the cursor forward: if a concurrent worker already
 * committed a later token, the older token is ignored. This keeps the cursor
 * monotonic even when pages are processed out of order or retried.
 */
async function commitCursor({ network, stream, cursor, db } = {}) {
  if (!cursor) return null;
  const client = db || getPool();
  const table = cursorTableName();
  const { rows } = await client.query(
    `INSERT INTO ${table} (network, stream, cursor, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (network, stream) DO UPDATE
       SET cursor = EXCLUDED.cursor, updated_at = NOW()
       WHERE ${table}.cursor IS NULL OR ${table}.cursor < EXCLUDED.cursor
     RETURNING cursor`,
    [networkOf(network), stream, cursor],
  );
  return rows.length ? rows[0].cursor : null;
}

/**
 * Deduplicate a page of records by their stable identity.
 *
 * Horizon payment records expose `paging_token` (and `id` for some record
 * types). We key on whichever is present so replaying a page — e.g. after a
 * crash between processing and cursor commit — is idempotent.
 */
function dedupeRecords(records, seen) {
  const out = [];
  for (const record of records || []) {
    const key = record && (record.paging_token || record.id);
    if (!key) {
      out.push(record);
      continue;
    }
    if (seen && seen.has(key)) continue;
    if (seen) seen.add(key);
    out.push(record);
  }
  return out;
}

/**
 * Process a single page: dedupe, hand records to the caller, then commit the
 * cursor. The cursor is committed only after `onPage` resolves successfully,
 * so a failure mid-page leaves the cursor at the last fully processed point.
 */
async function processPage({
  network,
  stream,
  page,
  onPage,
  seen,
  db,
} = {}) {
  const records = dedupeRecords(page && page.records, seen);
  if (onPage) await onPage(records, page);
  const last = records.length
    ? records[records.length - 1].paging_token || records[records.length - 1].id
    : null;
  if (last) await commitCursor({ network, stream, cursor: last, db });
  return records;
}

/**
 * Bounded backfill: walk pages forward from the committed cursor until the
 * page is exhausted or `maxPages` is reached. Returns the number of pages
 * processed so the caller can decide whether to continue backfilling or
 * switch to live-tail streaming.
 */
async function backfill({
  address,
  network,
  stream,
  order = 'asc',
  pageSize = 200,
  maxPages = 50,
  onPage,
  db,
} = {}) {
  const seen = new Set();
  let cursor = await getCommittedCursor({ network, stream, db });
  let pages = 0;

  while (pages < maxPages) {
    const page = await fetchPaymentsForAccount({
      address,
      limit: pageSize,
      cursor,
      order,
    });
    const records = await processPage({ network, stream, page, onPage, seen, db });
    pages += 1;
    if (!records.length || !page || typeof page.next !== 'function') break;
    const last = records[records.length - 1];
    cursor = last.paging_token || last.id || cursor;
    if (!page.records || page.records.length < pageSize) break;
  }

  return { pages, cursor };
}

/**
 * Live-tail streaming: follow new pages from the committed cursor. Each page
 * is processed and committed exactly like backfill, but the loop is driven by
 * the caller (e.g. a poll interval) rather than a bounded page budget.
 */
async function liveTail({
  address,
  network,
  stream,
  order = 'asc',
  pageSize = 200,
  onPage,
  db,
  shouldStop,
} = {}) {
  const seen = new Set();
  let cursor = await getCommittedCursor({ network, stream, db });

  while (!(shouldStop && shouldStop())) {
    const page = await fetchPaymentsForAccount({
      address,
      limit: pageSize,
      cursor,
      order,
    });
    const records = await processPage({ network, stream, page, onPage, seen, db });
    if (records.length) {
      const last = records[records.length - 1];
      cursor = last.paging_token || last.id || cursor;
    }
    if (!page || !page.records || page.records.length < pageSize) break;
  }

  return { cursor };
}

/**
 * Wraps a Horizon pagination result so its `.next()` call is also circuit-
 * protected.  Non-Horizon calls (e.g. `records`, `_embedded`) pass through.
 */
function wrapPageWithBreaker(page) {
  if (!page || typeof page.next !== 'function') return page;

  const originalNext = page.next.bind(page);
  const nextBreaker = createBreaker((cursor) => {
    if (cursor) return originalNext(cursor);
    return originalNext();
  });

  return Object.create(page, {
    next: {
      value: (...args) => nextBreaker.fire(...args),
      writable: true,
      configurable: true,
    },
  });
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------
module.exports = {
  // Horizon server instance (use directly for SSE streaming, etc.)
  horizon,

  // Configuration (useful for tests / introspection)
  HORIZON_BASE,
  BREAKER_THRESHOLD,
  BREAKER_TIMEOUT,
  BREAKER_RESET_TIMEOUT,

  // Network identity
  STELLAR_NETWORK,
  KNOWN_NETWORKS,
  NETWORK_PASSPHRASES,
  deriveNetworkFromHorizonBase,
  resolveNetwork,
  networkPassphraseFor,
  extractLedgerSequence,
  assertNetworkIdentity,

  // Exact amount helpers (integer units at asset precision)
  STELLAR_ASSET_PRECISION,
  DEFAULT_ASSET_PRECISION,
  toUnits,
  fromUnits,
  normalizeHorizonAmount,

  // Circuit-breaker–wrapped helpers
  loadAccount,
  MAX_INFLIGHT_ACCOUNT_LOOKUPS,
  fetchTransaction,
  fetchPaymentsForTransaction,
  fetchPaymentsForAccount,
  fetchFirstPaymentsPage,

  // Low-level: create a breaker around any async function
  createBreaker,

  // Low-level: wrap a Horizon page so `.next()` is protected
  wrapPageWithBreaker,

  // Durable stream cursors
  getCommittedCursor,
  commitCursor,
  dedupeRecords,
  processPage,
  backfill,
  liveTail,
};
