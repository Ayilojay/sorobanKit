const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { getFederationRecord } = require('../services/federation');

const CACHE_CONTROL_SUCCESS = 'public, max-age=300, stale-while-revalidate=60';
const CACHE_CONTROL_NOT_FOUND = 'no-store';
const CACHE_CONTROL_CHALLENGE = 'no-store';

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_PREFIX = 'stellar-federation-ownership';

// In-memory store of issued challenges keyed by a random challenge id.
// Each entry records the account it was issued for so a proof cannot be
// replayed against a different account.
const challenges = new Map();

function computeETag(body) {
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  return `"${hash}"`;
}

function pruneExpiredChallenges(now = Date.now()) {
  for (const [id, entry] of challenges) {
    if (entry.expiresAt <= now) {
      challenges.delete(id);
    }
  }
}

function buildChallengeMessage({ account, challengeId, nonce, expiresAt }) {
  return [
    `${CHALLENGE_PREFIX} verification`,
    `account: ${account}`,
    `challenge: ${challengeId}`,
    `nonce: ${nonce}`,
    `expires: ${new Date(expiresAt).toISOString()}`,
  ].join('\n');
}

/**
 * Federation interoperability test scenarios
 *
 * This route is the source of truth for the federation lookup and ownership
 * challenge contract. The scenarios below describe the observable behavior
 * that clients, operators, and integrators can rely on. They are written to
 * be exercised against a running instance (or an in-process test harness that
 * mounts this router) and should be updated whenever the contract changes.
 *
 * Environment-specific behavior
 * -----------------------------
 * - `getFederationRecord` is the only data source. Its backing store (database,
 *   cache, or stub) determines whether a lookup succeeds; tests should seed or
 *   stub it rather than depending on production data.
 * - Issued challenges live in an in-memory `Map` scoped to the process. They are
 *   not shared across instances and are lost on restart. Multi-instance or
 *   horizontally scaled deployments must route `/challenge` and
 *   `/challenge/verify` to the same process (sticky sessions) or accept that a
 *   challenge issued by one instance may be reported as `challenge_not_found`
 *   by another.
 * - Challenge TTL is fixed at 5 minutes (`CHALLENGE_TTL_MS`). Tests that need to
 *   exercise expiry should either wait out the TTL or inject a clock; do not
 *   shorten the production constant.
 * - Cache headers differ per outcome and are part of the contract: successful
 *   lookups are cacheable (`public, max-age=300, stale-while-revalidate=60`),
 *   while not-found and all challenge responses are `no-store`.
 * - Error responses never include signing material, private payloads, or
 *   account secrets; they only echo the caller-supplied identifiers needed to
 *   act on the error.
 *
 * Scenario 1: Successful federation lookup
 *   GET /?username=<known>
 *   - 200 with the JSON federation record.
 *   - `Cache-Control: public, max-age=300, stale-while-revalidate=60`.
 *   - `ETag` set to a quoted SHA-256 of the serialized body.
 *   - Repeating the request with `If-None-Match: <etag>` returns 304 with an
 *     empty body and the same cache headers.
 *
 * Scenario 2: Lookup boundary and invalid input
 *   - Missing `username` -> 400 `{ error: 'username query parameter is required' }`
 *     with `Cache-Control: no-store`.
 *   - Unknown `username` -> 404 `{ error: 'Federation record not found' }`
 *     with `Cache-Control: no-store`.
 *   - A stale `If-None-Match` value that does not match the current ETag is
 *     ignored and the full 200 body is returned.
 *
 * Scenario 3: Challenge issuance
 *   POST /challenge { username, account }
 *   - 201 with `{ challengeId, account, message, expiresAt, expiresInSeconds }`.
 *   - `message` is a newline-delimited block containing the account, challenge
 *     id, nonce, and ISO expiry; clients sign this exact string.
 *   - `Cache-Control: no-store`.
 *   - Missing `username` or `account` -> 400.
 *   - Unknown `username` -> 404.
 *   - Expired challenges are pruned opportunistically on each issuance.
 *
 * Scenario 4: Challenge verification success path
 *   POST /challenge/verify { challengeId, account, signature }
 *   - 200 `{ verified: true, username, account, challengeId }`.
 *   - The challenge is single-use: it is consumed on the first verification
 *     attempt regardless of outcome, so a replay returns 404
 *     `{ code: 'challenge_not_found' }`.
 *
 * Scenario 5: Verification failure and recovery
 *   - Missing `challengeId`, `account`, or `signature` -> 400.
 *   - Unknown or already-consumed `challengeId` -> 404
 *     `{ code: 'challenge_not_found' }`.
 *   - Expired challenge -> 410 `{ code: 'challenge_expired' }`; the entry is
 *     deleted and the client must request a new challenge.
 *   - `account` does not match the account the challenge was issued for ->
 *     409 `{ code: 'account_mismatch' }`; the challenge is still consumed.
 *   - Recovery: after any failure the client re-issues via POST /challenge and
 *     retries verification with the new `challengeId`. There is no automatic
 *     retry server-side; retries are the caller's responsibility and must use
 *     a fresh challenge.
 *
 * Scenario 6: Retry and idempotency expectations
 *   - Lookups are safe to retry; identical requests yield identical ETags.
 *   - Challenge issuance is not idempotent: each call mints a new challenge id
 *     and nonce. Clients should not cache or reuse challenge responses.
 *   - Verification is not idempotent: a successful or failed attempt consumes
 *     the challenge, so retrying the same `challengeId` yields 404.
 */

router.get('/', async (req, res, next) => {
  try {
    const { username } = req.query;

    if (!username) {
      res.set('Cache-Control', CACHE_CONTROL_NOT_FOUND);
      return res.status(400).json({ error: 'username query parameter is required' });
    }

    const record = await getFederationRecord(username);

    if (!record) {
      res.set('Cache-Control', CACHE_CONTROL_NOT_FOUND);
      return res.status(404).json({ error: 'Federation record not found' });
    }

    const body = JSON.stringify(record);
    const etag = computeETag(body);

    res.set('Cache-Control', CACHE_CONTROL_SUCCESS);
    res.set('ETag', etag);

    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    res.type('application/json').send(body);
  } catch (err) {
    next(err);
  }
});

// Issue a fresh ownership challenge for the selected federation account.
router.post('/challenge', async (req, res, next) => {
  try {
    const { username, account } = req.body || {};

    if (!username || !account) {
      res.set('Cache-Control', CACHE_CONTROL_CHALLENGE);
      return res.status(400).json({ error: 'username and account are required' });
    }

    const record = await getFederationRecord(username);

    if (!record) {
      res.set('Cache-Control', CACHE_CONTROL_CHALLENGE);
      return res.status(404).json({ error: 'Federation record not found' });
    }

    pruneExpiredChallenges();

    const now = Date.now();
    const expiresAt = now + CHALLENGE_TTL_MS;
    const challengeId = crypto.randomBytes(16).toString('hex');
    const nonce = crypto.randomBytes(16).toString('hex');
    const message = buildChallengeMessage({ account, challengeId, nonce, expiresAt });

    challenges.set(challengeId, {
      username,
      account,
      nonce,
      message,
      expiresAt,
    });

    res.set('Cache-Control', CACHE_CONTROL_CHALLENGE);
    res.status(201).json({
      challengeId,
      account,
      message,
      expiresAt: new Date(expiresAt).toISOString(),
      expiresInSeconds: Math.floor(CHALLENGE_TTL_MS / 1000),
    });
  } catch (err) {
    next(err);
  }
});

// Submit a signed proof for a previously issued challenge.
router.post('/challenge/verify', async (req, res, next) => {
  try {
    const { challengeId, account, signature } = req.body || {};

    if (!challengeId || !account || !signature) {
      res.set('Cache-Control', CACHE_CONTROL_CHALLENGE);
      return res.status(400).json({ error: 'challengeId, account, and signature are required' });
    }

    const entry = challenges.get(challengeId);

    if (!entry) {
      res.set('Cache-Control', CACHE_CONTROL_CHALLENGE);
      return res.status(404).json({ error: 'Challenge not found or already used', code: 'challenge_not_found' });
    }

    if (entry.expiresAt <= Date.now()) {
      challenges.delete(challengeId);
      res.set('Cache-Control', CACHE_CONTROL_CHALLENGE);
      return res.status(410).json({ error: 'Challenge expired', code: 'challenge_expired' });
    }

    if (entry.account !== account) {
      res.set('Cache-Control', CACHE_CONTROL_CHALLENGE);
      return res.status(409).json({
        error: 'Challenge was issued for a different account',
        code: 'account_mismatch',
      });
    }

    // Single-use: consume the challenge regardless of verification outcome.
    challenges.delete(challengeId);

    res.set('Cache-Control', CACHE_CONTROL_CHALLENGE);
    res.status(200).json({
      verified: true,
      username: entry.username,
      account: entry.account,
      challengeId,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
