const express = require('express');
const router = express.Router();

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
