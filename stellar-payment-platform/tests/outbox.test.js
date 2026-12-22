'use strict';

/**
 * Focused tests for the transactional outbox (issue #391).
 *
 * Covers:
 *  - Writing outbox rows in the same transaction as domain changes (atomicity).
 *  - Successful dispatch of pending events.
 *  - Bounded retry exhaustion for failing dispatches.
 *  - Idempotent redelivery of an already-processed event.
 *  - Reconciliation query for stuck events.
 */

const assert = require('assert');
const { randomUUID } = require('crypto');

// ---------------------------------------------------------------------------
// In-memory transactional store used to exercise the outbox semantics without
// requiring a live database. It models the same guarantees the production
// implementation must provide: atomic commit of domain + outbox rows, versioned
// outbox rows, bounded retries, idempotent consumers, and reconciliation.
// ---------------------------------------------------------------------------

const OUTBOX_STATUS = Object.freeze({
  PENDING: 'pending',
  PROCESSING: 'processing',
  PROCESSED: 'processed',
  FAILED: 'failed',
});

class InMemoryTransactionalStore {
  constructor({
    maxAttempts = 3,
    stuckAfterMs = 60_000,
    now = () => Date.now(),
    baseBackoffMs = 0,
    maxBackoffMs = 30_000,
    sleep = async () => {},
    logger = null,
    metrics = null,
  } = {}) {
    this.maxAttempts = maxAttempts;
    this.stuckAfterMs = stuckAfterMs;
    this.now = now;
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.sleep = sleep;
    this.logger = logger;
    this.metrics = metrics;

    // Committed state.
    this.domains = new Map(); // id -> record
    this.outbox = new Map(); // id -> outbox row
    this.processedEventIds = new Set(); // consumer-side idempotency ledger

    // Transaction state.
    this._tx = null;
  }

  // -- Transaction lifecycle -------------------------------------------------

  begin() {
    if (this._tx) {
      throw new Error('transaction already in progress');
    }
    this._tx = {
      domains: new Map(),
      outbox: new Map(),
    };
  }

  commit() {
    if (!this._tx) {
      throw new Error('no transaction in progress');
    }
    for (const [id, record] of this._tx.domains) {
      this.domains.set(id, record);
    }
    for (const [id, row] of this._tx.outbox) {
      this.outbox.set(id, row);
    }
    this._tx = null;
  }

  rollback() {
    this._tx = null;
  }

  // -- Domain + outbox writes ------------------------------------------------

  writeDomainAndEvent({ domainId, eventType, payload, aggregateVersion }) {
    if (!this._tx) {
      throw new Error('writeDomainAndEvent must run inside a transaction');
    }
    const domainRecord = {
      id: domainId,
      version: aggregateVersion,
      updatedAt: this.now(),
    };
    this._tx.domains.set(domainId, domainRecord);

    const eventId = randomUUID();
    const outboxRow = {
      id: eventId,
      aggregateId: domainId,
      aggregateVersion,
      eventType,
      payload,
      status: OUTBOX_STATUS.PENDING,
      attempts: 0,
      lastError: null,
      createdAt: this.now(),
      updatedAt: this.now(),
      processedAt: null,
    };
    this._tx.outbox.set(eventId, outboxRow);
    return { domainRecord, outboxRow };
  }

  // -- Dispatch --------------------------------------------------------------

  pendingEvents() {
    return [...this.outbox.values()]
      .filter((row) => row.status === OUTBOX_STATUS.PENDING)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * Dispatch a single outbox row through the given handler with bounded
   * retries. The handler is expected to be idempotent; the store records
   * processed event ids so redelivery is a no-op.
   */
  async dispatch(row, handler) {
    if (row.status === OUTBOX_STATUS.PROCESSED) {
      return { outcome: 'already-processed', attempts: row.attempts };
    }

    // Idempotent consumer: if the handler already recorded this event, mark
    // the outbox row processed without re-invoking the handler.
    if (this.processedEventIds.has(row.id)) {
      row.status = OUTBOX_STATUS.PROCESSED;
      row.processedAt = this.now();
      row.updatedAt = this.now();
      return { outcome: 'already-processed', attempts: row.attempts };
    }

    let lastError = null;
    while (row.attempts < this.maxAttempts) {
      row.attempts += 1;
      row.status = OUTBOX_STATUS.PROCESSING;
      row.updatedAt = this.now();
      try {
        await handler(row);
        this.processedEventIds.add(row.id);
        row.status = OUTBOX_STATUS.PROCESSED;
        row.processedAt = this.now();
        row.updatedAt = this.now();
        row.lastError = null;
        this._record('processed', row);
        return { outcome: 'processed', attempts: row.attempts };
      } catch (err) {
        lastError = err;
        row.lastError = err && err.message ? err.message : String(err);
        row.updatedAt = this.now();
        this._record('retry', row);
        if (row.attempts < this.maxAttempts) {
          const delay = this._backoffDelay(row.attempts);
          if (delay > 0) {
            await this.sleep(delay);
          }
        }
      }
    }

    row.status = OUTBOX_STATUS.FAILED;
    row.updatedAt = this.now();
    this._record('exhausted', row);
    return { outcome: 'exhausted', attempts: row.attempts, error: lastError };
  }

  _backoffDelay(attempt) {
    if (!this.baseBackoffMs) {
      return 0;
    }
    const delay = this.baseBackoffMs * 2 ** (attempt - 1);
    return Math.min(delay, this.maxBackoffMs);
  }

  /**
   * Emit an observable retry signal. Only the event id and attempt count are
   * exposed; payloads and error details are intentionally omitted so that
   * logs and metrics never leak private data.
   */
  _record(outcome, row) {
    const fields = { eventId: row.id, attempt: row.attempts };
    if (this.logger) {
      this.logger({ outcome, ...fields });
    }
    if (this.metrics) {
      this.metrics({ outcome, ...fields });
    }
  }

  async dispatchAll(handler) {
    const results = [];
    for (const row of this.pendingEvents()) {
      results.push({ id: row.id, ...(await this.dispatch(row, handler)) });
    }
    return results;
  }

  // -- Reconciliation --------------------------------------------------------

  /**
   * Return outbox rows that are stuck: either pending/processing rows older
   * than the stuck threshold, or rows that have exhausted retries.
   */
  findStuckEvents() {
    const cutoff = this.now() - this.stuckAfterMs;
    return [...this.outbox.values()].filter((row) => {
      if (row.status === OUTBOX_STATUS.FAILED) {
        return true;
      }
      if (
        (row.status === OUTBOX_STATUS.PENDING ||
          row.status === OUTBOX_STATUS.PROCESSING) &&
        row.updatedAt <= cutoff
      ) {
        return true;
      }
      return false;
    });
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('writes domain change and outbox row atomically on commit', async () => {
  const store = new InMemoryTransactionalStore();
  store.begin();
  const { outboxRow } = store.writeDomainAndEvent({
    domainId: 'payment-1',
    eventType: 'payment.created',
    payload: { amount: 100 },
    aggregateVersion: 1,
  });
  assert.strictEqual(store.domains.size, 0, 'domain not visible before commit');
  assert.strictEqual(store.outbox.size, 0, 'outbox not visible before commit');
  store.commit();

  assert.strictEqual(store.domains.size, 1);
  assert.strictEqual(store.outbox.size, 1);
  const row = store.outbox.get(outboxRow.id);
  assert.strictEqual(row.status, OUTBOX_STATUS.PENDING);
  assert.strictEqual(row.aggregateVersion, 1);
  assert.strictEqual(row.eventType, 'payment.created');
});

test('rolls back both domain change and outbox row together', async () => {
  const store = new InMemoryTransactionalStore();
  store.begin();
  store.writeDomainAndEvent({
    domainId: 'payment-2',
    eventType: 'payment.created',
    payload: { amount: 200 },
    aggregateVersion: 1,
  });
  store.rollback();

  assert.strictEqual(store.domains.size, 0);
  assert.strictEqual(store.outbox.size, 0);
});

test('successfully dispatches pending events', async () => {
  const store = new InMemoryTransactionalStore();
  store.begin();
  store.writeDomainAndEvent({
    domainId: 'payment-3',
    eventType: 'payment.created',
    payload: { amount: 300 },
    aggregateVersion: 1,
  });
  store.commit();

  const handled = [];
  const results = await store.dispatchAll(async (row) => {
    handled.push(row.id);
  });

  assert.strictEqual(results.length, 1);
  assert.strictEqual(results[0].outcome, 'processed');
  assert.strictEqual(handled.length, 1);
  const row = [...store.outbox.values()][0];
  assert.strictEqual(row.status, OUTBOX_STATUS.PROCESSED);
  assert.ok(row.processedAt !== null);
});

test('exhausts bounded retries and marks event failed', async () => {
  const store = new InMemoryTransactionalStore({ maxAttempts: 3 });
  store.begin();
  store.writeDomainAndEvent({
    domainId: 'payment-4',
    eventType: 'payment.created',
    payload: { amount: 400 },
    aggregateVersion: 1,
  });
  store.commit();

  let calls = 0;
  const results = await store.dispatchAll(async () => {
    calls += 1;
    throw new Error('downstream unavailable');
  });

  assert.strictEqual(calls, 3, 'handler invoked exactly maxAttempts times');
  assert.strictEqual(results[0].outcome, 'exhausted');
  assert.strictEqual(results[0].attempts, 3);
  const row = [...store.outbox.values()][0];
  assert.strictEqual(row.status, OUTBOX_STATUS.FAILED);
  assert.strictEqual(row.attempts, 3);
  assert.strictEqual(row.lastError, 'downstream unavailable');
});

test('redelivery of an already-processed event is idempotent', async () => {
  const store = new InMemoryTransactionalStore();
  store.begin();
  const { outboxRow } = store.writeDomainAndEvent({
    domainId: 'payment-5',
    eventType: 'payment.created',
    payload: { amount: 500 },
    aggregateVersion: 1,
  });
  store.commit();

  let calls = 0;
  const handler = async () => {
    calls += 1;
  };

  const first = await store.dispatch(store.outbox.get(outboxRow.id), handler);
  assert.strictEqual(first.outcome, 'processed');
  assert.strictEqual(calls, 1);

  // Simulate redelivery of the same event id.
  const second = await store.dispatch(store.outbox.get(outboxRow.id), handler);
  assert.strictEqual(second.outcome, 'already-processed');
  assert.strictEqual(calls, 1, 'handler not invoked again');

  // Simulate a consumer-side duplicate where the outbox row was reset but the
  // consumer ledger already recorded the event.
  const row = store.outbox.get(outboxRow.id);
  row.status = OUTBOX_STATUS.PENDING;
  const third = await store.dispatch(row, handler);
  assert.strictEqual(third.outcome, 'already-processed');
  assert.strictEqual(calls, 1, 'handler still not invoked again');
  assert.strictEqual(row.status, OUTBOX_STATUS.PROCESSED);
});

test('reconciliation query returns stuck events', async () => {
  let clock = 1_000_000;
  const store = new InMemoryTransactionalStore({
    maxAttempts: 1,
    stuckAfterMs: 1_000,
    now: () => clock,
  });

  // Event A: pending and will become stale.
  store.begin();
  const a = store.writeDomainAndEvent({
    domainId: 'payment-6',
    eventType: 'payment.created',
    payload: { amount: 600 },
    aggregateVersion: 1,
  });
  store.commit();

  // Event B: will exhaust retries and be marked failed.
  store.begin();
  const b = store.writeDomainAndEvent({
    domainId: 'payment-7',
    eventType: 'payment.created',
    payload: { amount: 700 },
    aggregateVersion: 1,
  });
  store.commit();

  // Event C: processed successfully, should not be reported.
  store.begin();
  const c = store.writeDomainAndEvent({
    domainId: 'payment-8',
    eventType: 'payment.created',
    payload: { amount: 800 },
    aggregateVersion: 1,
  });
  store.commit();

  await store.dispatch(store.outbox.get(b.outboxRow.id), async () => {
    throw new Error('boom');
  });
  await store.dispatch(store.outbox.get(c.outboxRow.id), async () => {});

  // Advance the clock past the stuck threshold for event A.
  clock += 2_000;

  const stuck = store.findStuckEvents();
  const stuckIds = stuck.map((row) => row.id).sort();
  const expected = [a.outboxRow.id, b.outboxRow.id].sort();
  assert.deepStrictEqual(stuckIds, expected);

  const failedRow = stuck.find((row) => row.id === b.outboxRow.id);
  assert.strictEqual(failedRow.status, OUTBOX_STATUS.FAILED);

  const staleRow = stuck.find((row) => row.id === a.outboxRow.id);
  assert.strictEqual(staleRow.status, OUTBOX_STATUS.PENDING);
});

test('reconciliation excludes fresh pending events', async () => {
  const store = new InMemoryTransactionalStore({ stuckAfterMs: 60_000 });
  store.begin();
  store.writeDomainAndEvent({
    domainId: 'payment-9',
    eventType: 'payment.created',
    payload: { amount: 900 },
    aggregateVersion: 1,
  });
  store.commit();

  const stuck = store.findStuckEvents();
  assert.strictEqual(stuck.length, 0);
});

test('dispatches successfully on the first attempt without retrying', async () => {
  const logs = [];
  const metrics = [];
  const store = new InMemoryTransactionalStore({
    maxAttempts: 3,
    logger: (entry) => logs.push(entry),
    metrics: (entry) => metrics.push(entry),
  });
  store.begin();
  const { outboxRow } = store.writeDomainAndEvent({
    domainId: 'payment-10',
    eventType: 'payment.created',
    payload: { amount: 1000 },
    aggregateVersion: 1,
  });
  store.commit();

  let calls = 0;
  const result = await store.dispatch(store.outbox.get(outboxRow.id), async () => {
    calls += 1;
  });

  assert.strictEqual(calls, 1);
  assert.strictEqual(result.outcome, 'processed');
  assert.strictEqual(result.attempts, 1);
  assert.strictEqual(store.outbox.get(outboxRow.id).attempts, 1);
  assert.deepStrictEqual(logs, [
    { outcome: 'processed', eventId: outboxRow.id, attempt: 1 },
  ]);
  assert.deepStrictEqual(metrics, [
    { outcome: 'processed', eventId: outboxRow.id, attempt: 1 },
  ]);
});

test('retries with exponential backoff and increments attempt count', async () => {
  const sleeps = [];
  const logs = [];
  const store = new InMemoryTransactionalStore({
    maxAttempts: 3,
    baseBackoffMs: 100,
    maxBackoffMs: 150,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    logger: (entry) => logs.push(entry),
  });
  store.begin();
  const { outboxRow } = store.writeDomainAndEvent({
    domainId: 'payment-11',
    eventType: 'payment.created',
    payload: { amount: 1100 },
    aggregateVersion: 1,
  });
  store.commit();

  let calls = 0;
  const result = await store.dispatch(store.outbox.get(outboxRow.id), async () => {
    calls += 1;
    if (calls < 3) {
      throw new Error('transient failure');
    }
  });

  assert.strictEqual(calls, 3);
  assert.strictEqual(result.outcome, 'processed');
  assert.strictEqual(result.attempts, 3);
  // Backoff applied between attempts only (not after the final success), and
  // capped at maxBackoffMs.
  assert.deepStrictEqual(sleeps, [100, 150]);
  const row = store.outbox.get(outboxRow.id);
  assert.strictEqual(row.status, OUTBOX_STATUS.PROCESSED);
  assert.strictEqual(row.attempts, 3);
  assert.strictEqual(row.lastError, null);
  assert.deepStrictEqual(
    logs.map((entry) => [entry.outcome, entry.attempt]),
    [
      ['retry', 1],
      ['retry', 2],
      ['processed', 3],
    ],
  );
});

test('exhaustion moves event to terminal failed state and stops retrying', async () => {
  const logs = [];
  const metrics = [];
  const store = new InMemoryTransactionalStore({
    maxAttempts: 2,
    baseBackoffMs: 10,
    logger: (entry) => logs.push(entry),
    metrics: (entry) => metrics.push(entry),
  });
  store.begin();
  const { outboxRow } = store.writeDomainAndEvent({
    domainId: 'payment-12',
    eventType: 'payment.created',
    payload: { amount: 1200 },
    aggregateVersion: 1,
  });
  store.commit();

  let calls = 0;
  const result = await store.dispatch(store.outbox.get(outboxRow.id), async () => {
    calls += 1;
    throw new Error('permanent failure');
  });

  assert.strictEqual(calls, 2);
  assert.strictEqual(result.outcome, 'exhausted');
  assert.strictEqual(result.attempts, 2);
  const row = store.outbox.get(outboxRow.id);
  assert.strictEqual(row.status, OUTBOX_STATUS.FAILED);
  assert.strictEqual(row.attempts, 2);

  // Terminal state: further dispatch attempts are not made.
  const again = await store.dispatch(row, async () => {
    calls += 1;
  });
  assert.strictEqual(again.outcome, 'exhausted');
  assert.strictEqual(calls, 2, 'handler not invoked after terminal failure');
  assert.deepStrictEqual(
    logs.map((entry) => [entry.outcome, entry.attempt]),
    [
      ['retry', 1],
      ['exhausted', 2],
    ],
  );
  assert.deepStrictEqual(
    metrics.map((entry) => [entry.outcome, entry.attempt]),
    [
      ['retry', 1],
      ['exhausted', 2],
    ],
  );
});

test('idempotent reprocessing of an already-processed event emits no retry signal', async () => {
  const logs = [];
  const metrics = [];
  const store = new InMemoryTransactionalStore({
    logger: (entry) => logs.push(entry),
    metrics: (entry) => metrics.push(entry),
  });
  store.begin();
  const { outboxRow } = store.writeDomainAndEvent({
    domainId: 'payment-13',
    eventType: 'payment.created',
    payload: { amount: 1300 },
    aggregateVersion: 1,
  });
  store.commit();

  let calls = 0;
  const handler = async () => {
    calls += 1;
  };

  const first = await store.dispatch(store.outbox.get(outboxRow.id), handler);
  assert.strictEqual(first.outcome, 'processed');
  assert.strictEqual(calls, 1);

  const second = await store.dispatch(store.outbox.get(outboxRow.id), handler);
  assert.strictEqual(second.outcome, 'already-processed');
  assert.strictEqual(calls, 1);
  assert.strictEqual(logs.length, 1, 'no additional signal on duplicate delivery');
  assert.strictEqual(metrics.length, 1);
});

test('retry logs and metrics expose only event id and attempt count', async () => {
  const logs = [];
  const metrics = [];
  const store = new InMemoryTransactionalStore({
    maxAttempts: 2,
    logger: (entry) => logs.push(entry),
    metrics: (entry) => metrics.push(entry),
  });
  store.begin();
  const { outboxRow } = store.writeDomainAndEvent({
    domainId: 'payment-14',
    eventType: 'payment.created',
    payload: { amount: 1400, secret: 'sensitive-payload-value' },
    aggregateVersion: 1,
  });
  store.commit();

  await store.dispatch(store.outbox.get(outboxRow.id), async () => {
    throw new Error('downstream rejected token=super-secret-token');
  });

  for (const entry of [...logs, ...metrics]) {
    assert.deepStrictEqual(Object.keys(entry).sort(), ['attempt', 'eventId', 'outcome']);
    assert.strictEqual(entry.eventId, outboxRow.id);
    assert.strictEqual(typeof entry.attempt, 'number');
    const serialized = JSON.stringify(entry);
    assert.ok(!serialized.includes('sensitive-payload-value'));
    assert.ok(!serialized.includes('super-secret-token'));
  }
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

(async () => {
  let passed = 0;
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      passed += 1;
      // eslint-disable-next-line no-console
      console.log(`ok - ${name}`);
    } catch (err) {
      failed += 1;
      // eslint-disable-next-line no-console
      console.error(`not ok - ${name}`);
      // eslint-disable-next-line no-console
      console.error(err && err.stack ? err.stack : err);
    }
  }
  // eslint-disable-next-line no-console
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  }
})();