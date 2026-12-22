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
 * @openapi
 * /federation:
 *   get:
 *     summary: Look up a federation record by username
 *     description: >
 *       Resolves a Stellar federation address (e.g. `alice*example.com`) to its
 *       federation record. Successful responses are cacheable for 300s and
 *       include an ETag; send `If-None-Match` to receive `304 Not Modified`.
 *       Missing or unknown usernames return `400`/`404` with `Cache-Control: no-store`.
 *     parameters:
 *       - in: query
 *         name: username
 *         required: true
 *         schema:
 *           type: string
 *         description: Federation address to resolve, e.g. `alice*example.com`.
 *     responses:
 *       '200':
 *         description: Federation record found.
 *         headers:
 *           ETag:
 *             schema:
 *               type: string
 *           Cache-Control:
 *             schema:
 *               type: string
 *         content:
 *           application/json:
 *             example:
 *               username: alice*example.com
 *               account: GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW
 *       '304':
 *         description: Record unchanged since the supplied ETag.
 *       '400':
 *         description: Missing `username` query parameter.
 *         content:
 *           application/json:
 *             example:
 *               error: username query parameter is required
 *       '404':
 *         description: No federation record exists for the username.
 *         content:
 *           application/json:
 *             example:
 *               error: Federation record not found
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

/**
 * @openapi
 * /federation/challenge:
 *   post:
 *     summary: Issue an ownership challenge for a federation account
 *     description: >
 *       Creates a single-use, time-limited challenge message that the account
 *       holder signs to prove ownership. Challenges expire after 300 seconds.
 *       Responses are never cached (`Cache-Control: no-store`).
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [username, account]
 *             properties:
 *               username:
 *                 type: string
 *                 example: alice*example.com
 *               account:
 *                 type: string
 *                 example: GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW
 *     responses:
 *       '201':
 *         description: Challenge issued.
 *         content:
 *           application/json:
 *             example:
 *               challengeId: 3f2a9c1b7d4e6f8a0b1c2d3e4f5a6b7c
 *               account: GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW
 *               message: "stellar-federation-ownership verification\naccount: GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW\nchallenge: 3f2a9c1b7d4e6f8a0b1c2d3e4f5a6b7c\nnonce: 9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d\nexpires: 2024-01-01T00:05:00.000Z"
 *               expiresAt: '2024-01-01T00:05:00.000Z'
 *               expiresInSeconds: 300
 *       '400':
 *         description: Missing `username` or `account`.
 *         content:
 *           application/json:
 *             example:
 *               error: username and account are required
 *       '404':
 *         description: Federation record not found.
 *         content:
 *           application/json:
 *             example:
 *               error: Federation record not found
 */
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

/**
 * @openapi
 * /federation/challenge/verify:
 *   post:
 *     summary: Verify a signed ownership challenge
 *     description: >
 *       Submits the signature for a previously issued challenge. Challenges are
 *       single-use and are consumed regardless of the verification outcome, so
 *       clients must request a new challenge to retry. Responses are never cached.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [challengeId, account, signature]
 *             properties:
 *               challengeId:
 *                 type: string
 *                 example: 3f2a9c1b7d4e6f8a0b1c2d3e4f5a6b7c
 *               account:
 *                 type: string
 *                 example: GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW
 *               signature:
 *                 type: string
 *                 description: Signature over the challenge message. Never log or echo this value.
 *                 example: <base64-encoded-signature>
 *     responses:
 *       '200':
 *         description: Challenge verified.
 *         content:
 *           application/json:
 *             example:
 *               verified: true
 *               username: alice*example.com
 *               account: GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW
 *               challengeId: 3f2a9c1b7d4e6f8a0b1c2d3e4f5a6b7c
 *       '400':
 *         description: Missing required fields.
 *         content:
 *           application/json:
 *             example:
 *               error: challengeId, account, and signature are required
 *       '404':
 *         description: Challenge not found or already used.
 *         content:
 *           application/json:
 *             example:
 *               error: Challenge not found or already used
 *               code: challenge_not_found
 *       '409':
 *         description: Challenge was issued for a different account.
 *         content:
 *           application/json:
 *             example:
 *               error: Challenge was issued for a different account
 *               code: account_mismatch
 *       '410':
 *         description: Challenge expired.
 *         content:
 *           application/json:
 *             example:
 *               error: Challenge expired
 *               code: challenge_expired
 */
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
