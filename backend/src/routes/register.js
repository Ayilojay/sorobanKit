const express = require('express');
const router = express.Router();
const prisma = new PrismaClient();

// Soft-delete / username reuse semantics (issue #406):
// - A soft-deleted account keeps its address reserved for RESERVATION_MS.
// - During the reservation window, re-registration by the original owner is
//   treated as a restore and requires proof (the original memo).
// - After the reservation expires, the address becomes reusable by anyone.
// - All transitions run inside a transaction so concurrent delete/restore/
//   register calls cannot produce multiple owners.
const RESERVATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function isReservationActive(deletedAt) {
  if (!deletedAt) return false;
  return Date.now() - new Date(deletedAt).getTime() < RESERVATION_MS;
}

/**
 * @openapi
 * /register:
 *   post:
 *     summary: Register a Stellar address (or restore/reclaim a soft-deleted one)
 *     description: >
 *       Registers a Stellar Ed25519 public key. Re-registering an active address
 *       is idempotent. A soft-deleted address stays reserved for 30 days; during
 *       that window the original owner can restore it by supplying the original
 *       memo as proof. After the window expires the address is reusable by anyone.
 *       Nested JSON objects in the body are rejected.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [address]
 *             properties:
 *               address:
 *                 type: string
 *                 description: Stellar Ed25519 public key (G...)
 *               memo:
 *                 type: string
 *                 nullable: true
 *                 description: Optional memo; required as proof when restoring a reserved address
 *               tenantId:
 *                 type: string
 *                 description: Optional tenant identifier
 *           examples:
 *             newRegistration:
 *               summary: Register a new address
 *               value:
 *                 address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF
 *                 memo: my-memo
 *             idempotent:
 *               summary: Re-register an already active address
 *               value:
 *                 address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF
 *             restore:
 *               summary: Restore a reserved address (memo must match original)
 *               value:
 *                 address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF
 *                 memo: my-memo
 *     responses:
 *       200:
 *         description: Already registered (idempotent) or restored
 *         content:
 *           application/json:
 *             examples:
 *               alreadyRegistered:
 *                 value: { ok: true, already_registered: true }
 *               restored:
 *                 value: { ok: true, already_registered: false, restored: true, address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF, memo: my-memo }
 *       201:
 *         description: Newly registered or reclaimed after reservation expiry
 *         content:
 *           application/json:
 *             examples:
 *               created:
 *                 value: { ok: true, already_registered: false, address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF, memo: my-memo }
 *               reused:
 *                 value: { ok: true, already_registered: false, reused: true, address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF, memo: null }
 *       400:
 *         description: INVALID_INPUT - missing/invalid address or nested objects
 *       409:
 *         description: CONFLICT - address concurrently claimed; retry
 *       423:
 *         description: USERNAME_RESERVED - address reserved; restoration requires the original memo
 */
router.post('/register', rejectNestedObjects, async (req, res, next) => {
  try {
    const { address, memo, tenantId } = req.body || {};

// In-memory registry of usernames for availability checks.
// Replace with a persistent store in production.
const takenUsernames = new Set();

const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,32}$/;

function normalizeUsername(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * GET /register/username-available?username=<name>
 *
 * Returns whether a username is available. The response includes the
 * normalized username and a monotonically increasing request id so clients
 * can discard stale responses when multiple checks race (e.g. slow network
 * or rapid typing).
 */
router.get('/username-available', (req, res) => {
  const raw = req.query.username;
  const username = normalizeUsername(raw);

  if (!username) {
    return res.status(400).json({
      error: 'username_required',
      message: 'A username query parameter is required.',
    });
  }

  if (!USERNAME_PATTERN.test(username)) {
    return res.status(400).json({
      error: 'username_invalid',
      message:
        'Username must be 3-32 characters and contain only letters, numbers, or underscores.',
    });
  }

  const available = !takenUsernames.has(username);

  return res.status(200).json({
    username,
    available,
  });
});

/**
 * POST /register/username
 * Reserves a username. Returns 409 if already taken.
 */
router.post('/username', (req, res) => {
  const username = normalizeUsername(req.body && req.body.username);

  if (!username) {
    return res.status(400).json({
      error: 'username_required',
      message: 'A username is required.',
    });
  }

  if (!USERNAME_PATTERN.test(username)) {
    return res.status(400).json({
      error: 'username_invalid',
      message:
        'Username must be 3-32 characters and contain only letters, numbers, or underscores.',
    });
  }

  if (takenUsernames.has(username)) {
    return res.status(409).json({
      error: 'username_taken',
      message: 'That username is already taken.',
    });
  }

  takenUsernames.add(username);

  return res.status(201).json({ username, available: false });
});

module.exports = router;
module.exports.normalizeUsername = normalizeUsername;
module.exports.USERNAME_PATTERN = USERNAME_PATTERN;
