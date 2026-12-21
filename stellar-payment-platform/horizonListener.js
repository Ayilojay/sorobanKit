// ---------------------------------------------------------------------------
// #52 — SSE Horizon Listener for Real-Time Payment Detection
// ---------------------------------------------------------------------------
// This background service connects to the Stellar Horizon network using
// Server-Sent Events (SSE) to monitor incoming payments for all public keys
// registered in the local federation database.
//
// Usage:
//   npm run listener                  (testnet, default)
//   HORIZON_NETWORK=public npm run listener  (mainnet)
// ---------------------------------------------------------------------------

const { createClient } = require('redis');
const { prisma } = require('./prismaClient');
const { logger } = require('./src/logger');
const { poolGet, poolRun } = require('./src/db');
const {
  dispatchPaymentWebhooks,
  startWebhookWorker,
  closeWebhookQueue,
} = require('./src/webhookWorker');
const {
  horizon,
  createBreaker,
} = require('./src/services/stellarService');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const NETWORK = process.env.HORIZON_NETWORK || 'testnet';

const HORIZON_URLS = {
  testnet: 'https://horizon-testnet.stellar.org',
  public: 'https://horizon.stellar.org',
};

const HORIZON_URL = HORIZON_URLS[NETWORK] || HORIZON_URLS.testnet;
const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_MS, 10) || 60000;

// ---------------------------------------------------------------------------
// Network identity policy (#385)
// ---------------------------------------------------------------------------
// Every ledger transaction is uniquely identified by (network, tx_hash): the
// same hash can legitimately exist on testnet and public. The network label
// written to the database is derived as follows:
//   1. If HORIZON_NETWORK is set, use it verbatim (e.g. "testnet", "public").
//   2. Otherwise, if HORIZON_BASE / HORIZON_URL points at a known Horizon
//      endpoint, map it to "testnet" or "public".
//   3. Otherwise fall back to "testnet" (the listener's default network).
// This value is used both in the ingestion upsert `where` clause and in the
// `data` payload so re-ingesting the same hash on another network creates a
// distinct row instead of overwriting the existing one.
const NETWORK_ALIASES = {
  testnet: 'testnet',
  public: 'public',
  mainnet: 'public',
};

// Stellar network passphrases. Used to stamp ingested events with the ledger
// identity they were observed on so payment-intent reconciliation can match on
// (network, tx_hash) and flag cross-network mismatches instead of reconciling
// an intent against a transaction from a different network.
const NETWORK_PASSPHRASES = {
  testnet: 'Test SDF Network ; September 2015',
  public: 'Public Global Stellar Network ; September 2015',
};

const resolveNetworkPassphrase = (networkId) =>
  NETWORK_PASSPHRASES[networkId] || null;

const deriveNetwork = () => {
  const explicit = process.env.HORIZON_NETWORK;
  if (explicit) {
    const normalized = String(explicit).trim().toLowerCase();
    return NETWORK_ALIASES[normalized] || normalized;
  }

  const base = process.env.HORIZON_BASE || process.env.HORIZON_URL;
  if (base) {
    const lower = String(base).toLowerCase();
    if (lower.includes('horizon.stellar.org')) return 'public';
    if (lower.includes('horizon-testnet.stellar.org')) return 'testnet';
  }

  return 'testnet';
};

const NETWORK_ID = deriveNetwork();
const NETWORK_PASSPHRASE = resolveNetworkPassphrase(NETWORK_ID);

// ---------------------------------------------------------------------------
// Asset precision & exact amount conversion (#384)
// ---------------------------------------------------------------------------
// Stellar assets are stored on-ledger as integers scaled by 10^7 (7 decimal
// places). We persist monetary values as exact integer "units" at the asset's
// precision rather than as floating point. Rounding is half-up at the asset
// precision so a Horizon decimal amount converts deterministically.
const DEFAULT_ASSET_PRECISION = 7;

const resolveAssetPrecision = (payment) => {
  if (payment && Number.isInteger(payment.asset_precision)) {
    return payment.asset_precision;
  }
  return DEFAULT_ASSET_PRECISION;
};

/**
 * Convert a Horizon decimal amount string (e.g. "12.3456789") into exact
 * integer units at the given precision, rounding half-up.
 *
 * @param {string|number} amount
 * @param {number} precision
 * @returns {bigint}
 */
const toAmountUnits = (amount, precision = DEFAULT_ASSET_PRECISION) => {
  const scale = 10n ** BigInt(precision);
  const raw = String(amount ?? '0').trim();
  if (!raw) return 0n;

  const negative = raw.startsWith('-');
  const unsigned = negative ? raw.slice(1) : raw;

  const [wholePart, fracPart = ''] = unsigned.split('.');
  const whole = BigInt(wholePart || '0');

  // Pad/truncate the fractional part to `precision` digits, then round
  // half-up based on the first dropped digit.
  const padded = (fracPart + '0'.repeat(precision + 1)).slice(0, precision + 1);
  const keptFrac = padded.slice(0, precision);
  const roundDigit = Number(padded[precision] || '0');

  let units = whole * scale + BigInt(keptFrac || '0');
  if (roundDigit >= 5) units += 1n;

  return negative ? -units : units;
};

// Reconnect backoff: base 1s, doubling per attempt, capped at this value.
const HORIZON_RECONNECT_MAX_MS =
  parseInt(process.env.HORIZON_RECONNECT_MAX_MS, 10) || 60000;
const RECONNECT_BASE_MS = 1000;

/**
 * Compute the reconnect delay for a given (zero-based) attempt number:
 * min(1000 * 2^attempt, HORIZON_RECONNECT_MAX_MS).
 *
 * @param {number} attempt
 * @returns {number} delay in milliseconds
 */
const reconnectDelay = (attempt) => {
  const exp = RECONNECT_BASE_MS * Math.pow(2, Math.max(0, attempt));
  return Math.min(exp, HORIZON_RECONNECT_MAX_MS);
};

// ---------------------------------------------------------------------------
// Redis — cursor persistence
// ---------------------------------------------------------------------------
// The last processed Horizon paging_token is stored under this key so the
// listener can resume exactly where it left off after a restart instead of
// re-starting from "now" and missing events that arrived while it was down.
const CURSOR_KEY = 'horizon:cursor';

const redisClient = process.env.REDIS_URL
  ? createClient({ url: process.env.REDIS_URL })
  : null;

if (redisClient) {
  redisClient.on('error', (err) =>
    logger.error(err, 'Horizon listener — Redis client error'),
  );
}

/**
 * Returns the stored Horizon paging_token, or `'now'` when Redis is
 * unavailable or no cursor has been saved yet.
 *
 * @returns {Promise<string>}
 */
const loadCursor = async () => {
  if (!redisClient) return 'now';
  try {
    const stored = await redisClient.get(CURSOR_KEY);
    if (stored) {
      logger.info(`[horizonListener] Resuming from stored cursor: ${stored}`);
      return stored;
    }
  } catch (err) {
    logger.warn(
      { err },
      '[horizonListener] Could not read cursor from Redis; starting from now',
    );
  }
  return 'now';
};

/**
 * Persists the latest processed Horizon paging_token to Redis.
 * Errors are logged but never surface to the caller — a missed write
 * means the worst case is re-processing a single event after restart.
 *
 * @param {string} pagingToken
 */
const saveCursor = async (pagingToken) => {
  if (!redisClient || !pagingToken) return;
  try {
    await redisClient.set(CURSOR_KEY, pagingToken);
  } catch (err) {
    logger.warn(
      { err, pagingToken },
      '[horizonListener] Could not save cursor to Redis',
    );
  }
};

// ---------------------------------------------------------------------------
// Horizon Health-Check Circuit Breaker
// ---------------------------------------------------------------------------
// Wraps a lightweight Horizon query so we can detect outages fast and avoid
// opening new streams (or polling the DB) while Horizon is unreachable.
const healthCheckBreaker = createBreaker(
  () => horizon.ledgers().latest().call(),
  { timeout: 5000, volumeThreshold: 3 },
);

// ---------------------------------------------------------------------------
// Stream Management
// ---------------------------------------------------------------------------
const activeStreams = new Map();
// Tracks pending reconnect timers so shutdown can cancel them.
const reconnectTimers = new Map();
// Tracks the current reconnect attempt count per account.
const reconnectAttempts = new Map();
// Set once shutdown begins so no new reconnects are scheduled.
let shuttingDown = false;

// ---------------------------------------------------------------------------
// Formatting Helpers
// ---------------------------------------------------------------------------
const timestamp = () => new Date().toISOString();

const formatPayment = (payment, trackedAccount) => {
  const direction = payment.to === trackedAccount ? 'INCOMING' : 'OUTGOING';
  const asset =
    payment.asset_type === 'native'
      ? 'XLM'
      : `${payment.asset_code}:${payment.asset_issuer}`;

  return [
    `[${timestamp()}] 💸 ${direction} PAYMENT DETECTED`,
    `  Account:     ${trackedAccount}`,
    `  From:        ${payment.from}`,
    `  To:          ${payment.to}`,
    `  Amount:      ${payment.amount} ${asset}`,
    `  Tx Hash:     ${payment.transaction_hash}`,
    `  Created:     ${payment.created_at}`,
    '  ─────────────────────────────────────────',
  ].join('\n');
};

// ---------------------------------------------------------------------------
// Stream Management
// ---------------------------------------------------------------------------

/**
 * Schedule a reconnect for an account using exponential backoff.
 * The cursor is re-loaded from Redis at reconnect time so the stream
 * resumes from the last processed event rather than replaying or missing.
 *
 * @param {string} accountId
 */
const scheduleReconnect = (accountId) => {
  if (shuttingDown) return;
  if (reconnectTimers.has(accountId)) return; // already scheduled

  const attempt = reconnectAttempts.get(accountId) || 0;
  const delay = reconnectDelay(attempt);

  logger.warn(
    `[${timestamp()}] 🔄 Reconnect attempt ${attempt + 1} for ${accountId} in ${delay}ms`,
  );

  const timer = setTimeout(async () => {
    reconnectTimers.delete(accountId);
    if (shuttingDown) return;

    try {
      const cursor = await loadCursor();
      reconnectAttempts.set(accountId, attempt + 1);
      watchAccount(accountId, cursor);
    } catch (err) {
      // Never let a reconnect failure crash the process.
      logger.error(
        { err },
        `[${timestamp()}] ❌ Reconnect failed for ${accountId}; retrying`,
      );
      scheduleReconnect(accountId);
    }
  }, delay);

  // Don't keep the event loop alive solely for a pending reconnect.
  if (typeof timer.unref === 'function') timer.unref();

  reconnectTimers.set(accountId, timer);
};

/**
 * Open a payment SSE stream for a single Stellar account.
 * On error/close the stream is removed from the active map and a reconnect
 * is scheduled with exponential backoff, resuming from the Redis cursor.
 *
 * @param {string} accountId  Stellar public key to watch.
 * @param {string} [startCursor='now']  Horizon paging_token to resume from.
 */
const watchAccount = (accountId, startCursor = 'now') => {
  if (activeStreams.has(accountId)) {
    return; // Already watching
  }
  if (shuttingDown) return;

  logger.info(`[${timestamp()}] 👁️  Watching payments for ${accountId} (cursor: ${startCursor})`);

  let closed = false;

  const handleDisconnect = (error) => {
    if (closed) return;
    closed = true;

    if (error) {
      logger.error(
        `[${timestamp()}] ⚠️  Stream error for ${accountId}:`,
        error?.message || error,
      );
    } else {
      logger.warn(
        `[${timestamp()}] ⚠️  Stream closed for ${accountId}`,
      );
    }

    activeStreams.delete(accountId);
    scheduleReconnect(accountId);
  };

  let closeStream;
  try {
    closeStream = horizon
      .payments()
      .forAccount(accountId)
      .cursor(startCursor)
      .stream({
        onmessage: (payment) => {
          if (payment.type === 'payment' || payment.type_i === 1) {
            logger.info(formatPayment(payment, accountId));

            // Persist the cursor before dispatching so a crash after dispatch
            // doesn't re-deliver the same event on the next restart.
            if (payment.paging_token) {
              saveCursor(payment.paging_token);
            }

            // A successful event means the connection is healthy again.
            reconnectAttempts.set(accountId, 0);

            // Attach exact monetary units and network identity so downstream
            // ingestion upserts key on (network, tx_hash) and store amounts as
            // exact integers rather than floats. The network passphrase and
            // ledger sequence travel with the event so payment-intent
            // reconciliation can verify the ledger identity it matched on.
            const assetPrecision = resolveAssetPrecision(payment);
            const ledgerSequence = Number.isInteger(payment.ledger)
              ? payment.ledger
              : null;
            const enrichedPayment = {
              ...payment,
              network: NETWORK_ID,
              network_passphrase: NETWORK_PASSPHRASE,
              ledger_sequence: ledgerSequence,
              asset_precision: assetPrecision,
              amount_units: toAmountUnits(payment.amount, assetPrecision),
              fee_units: toAmountUnits(payment.fee_paid, assetPrecision),
            };

            dispatchPaymentWebhooks({
              prisma,
              poolGetFn: poolGet,
              poolRunFn: poolRun,
              payment: enrichedPayment,
            }).catch((err) =>
              logger.error(
                `[${timestamp()}] ⚠️  Webhook dispatch failed for tx ${payment.transaction_hash}:`,
                err?.message || err,
              ),
            );
          }
        },
        onerror: (error) => handleDisconnect(error),
      });
  } catch (err) {
    // Synchronous failure opening the stream — treat as a disconnect.
    handleDisconnect(err);
    return;
  }

  activeStreams.set(accountId, () => {
    closed = true;
    if (typeof closeStream === 'function') closeStream();
  });
};

/**
 * Query the local database for all registered public keys and open
 * streams for any that aren't already being watched.
 */
const syncWatchedAccounts = async () => {
  // Fast-fail when Horizon is known to be down — don't waste resources
  // opening streams that will immediately error.
  try {
    await healthCheckBreaker.fire();
  } catch {
    logger.warn(
      `[${timestamp()}] ⏸️  Horizon health check failed; skipping stream sync`,
    );
    return;
  }

  try {
    const rows = await prisma.user.findMany({
      distinct: ['address'],
      select: { address: true },
    });

    const currentAddresses = new Set(rows.map((r) => r.address));

    // Load the stored cursor once per sync cycle so newly opened streams
    // resume from the same position as the last processed event.
    const cursor = await loadCursor();

    // Start watching new accounts
    for (const { address } of rows) {
      if (!activeStreams.has(address)) {
        watchAccount(address, cursor);
      }
    }

    // Stop watching removed accounts
    for (const [address, closeFn] of activeStreams) {
      if (!currentAddresses.has(address)) {
        logger.info(`[${timestamp()}] 🛑 Stopped watching removed account ${address}`);
        if (typeof closeFn === 'function') closeFn();
        activeStreams.delete(address);
      }
    }

    logger.info(
      `[${timestamp()}] 📡 Actively monitoring ${activeStreams.size} account(s)`,
    );
  } catch (err) {
    logger.error(`[${timestamp()}] ❌ Failed to sync watched accounts:`, err.message);
  }
};

// ---------------------------------------------------------------------------
// Graceful Shutdown
// ---------------------------------------------------------------------------
const shutdown = async () => {
  logger.info(`\n[${timestamp()}] Shutting down Horizon listener...`);
  shuttingDown = true;
  for (const [address, timer] of reconnectTimers) {
    clearTimeout(timer);
    logger.info(`  Cancelled pending reconnect for ${address}`);
  }
  reconnectTimers.clear();
  for (const [address, closeFn] of activeStreams) {
    if (typeof closeFn === 'function') closeFn();
    logger.info(`  Closed stream for ${address}`);
  }
  activeStreams.clear();
  await closeWebhookQueue();
  if (redisClient) {
    try {
      await redisClient.quit();
    } catch {
      // best-effort disconnect
    }
  }
  await prisma.$disconnect();
  process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const main = async () => {
  logger.info('═══════════════════════════════════════════════════════');
  logger.info('  Stellar Horizon Payment Listener');
  logger.info(`  Network:  ${NETWORK.toUpperCase()}`);
  logger.info(`  Horizon:  ${HORIZON_URL}`);
  logger.info(`  Poll:     every ${POLL_INTERVAL_MS / 1000}s for new accounts`);
  logger.info('═══════════════════════════════════════════════════════');

  // Connect to Redis when configured so the cursor can be loaded and saved.
  if (redisClient) {
    try {
      await redisClient.connect();
      logger.info('[horizonListener] Connected to Redis for cursor persistence');
    } catch (err) {
      logger.warn(
        { err },
        '[horizonListener] Redis unavailable — cursor persistence disabled for this run',
      );
    }
  }

  // Initial sync
  await syncWatchedAccounts();

  // Start the durable Redis-backed webhook delivery worker.
  startWebhookWorker({ prisma, poolRunFn: poolRun });

  // Periodically check for newly registered accounts
  setInterval(syncWatchedAccounts, POLL_INTERVAL_MS);
};

main().catch((err) => {
  logger.error('Fatal error starting Horizon listener:', err);
  process.exit(1);
});

// Exported for unit tests only.
module.exports = {
  loadCursor,
  saveCursor,
  CURSOR_KEY,
  watchAccount,
  syncWatchedAccounts,
  reconnectDelay,
  scheduleReconnect,
  HORIZON_RECONNECT_MAX_MS,
  deriveNetwork,
  NETWORK_ID,
  NETWORK_PASSPHRASE,
  resolveNetworkPassphrase,
  toAmountUnits,
  resolveAssetPrecision,
  DEFAULT_ASSET_PRECISION,
};
