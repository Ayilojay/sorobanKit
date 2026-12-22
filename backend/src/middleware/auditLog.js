const crypto = require('crypto');

/**
 * Generates a short, non-sensitive support reference for unexpected errors.
 * The reference is a random correlation ID only; it never encodes request
 * payloads, credentials, or account data.
 */
function generateSupportReference() {
  return `SUP-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}

/**
 * Express error-handling middleware that logs unexpected errors and attaches
 * a support reference to the response so clients can quote it to support.
 *
 * Expected (client) errors (status < 500) are passed through unchanged so
 * existing behavior is preserved. Only unexpected server errors receive a
 * support reference.
 */
function auditLogErrorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  const status = err && Number.isInteger(err.status) ? err.status : 500;

  if (status < 500) {
    return next(err);
  }

  const supportReference = generateSupportReference();

  // Log only safe, non-sensitive diagnostics.
  const logEntry = {
    supportReference,
    method: req && req.method,
    path: req && req.originalUrl ? req.originalUrl.split('?')[0] : undefined,
    status,
    errorName: err && err.name ? err.name : 'Error',
    timestamp: new Date().toISOString(),
  };

  // eslint-disable-next-line no-console
  console.error('[auditLog] unexpected API error', JSON.stringify(logEntry));

  res.status(status).json({
    error: 'An unexpected error occurred. Please contact support with the reference below.',
    supportReference,
  });
}

module.exports = {
  auditLogErrorHandler,
  generateSupportReference,
};
