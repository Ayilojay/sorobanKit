'use strict';

/**
 * Opaque cursor pagination for mutable collections.
 *
 * Cursors encode { createdAt, id } in base64-JSON for stable tie-break ordering.
 * A snapshot boundary (snapshotAt) is embedded in the cursor so that records
 * inserted after the first page are excluded from subsequent pages.
 *
 * Collection type is embedded in the cursor to prevent cross-collection reuse.
 *
 * Lifecycle
 * ---------
 * 1. First page: call `buildCursorQuery(null, collection)`. No cursor is
 *    decoded; a fresh `snapshotAt` (current time, ISO-8601) is returned and
 *    `afterCreatedAt` / `afterId` are null. The caller must apply the
 *    snapshot boundary (`createdAt <= snapshotAt`) to its query.
 * 2. Subsequent pages: pass the cursor returned by the previous page to
 *    `buildCursorQuery(cursor, collection)`. The original `snapshotAt` is
 *    carried forward so records inserted after the first page remain
 *    invisible, and `afterCreatedAt` / `afterId` give the tie-break position
 *    (records strictly after that (createdAt, id) pair).
 * 3. Next cursor: call `buildNextCursor({ items, hasMore, collection,
 *    snapshotAt })` with the page just returned. It returns `null` when
 *    `hasMore` is false or the page is empty, signalling the end of the
 *    result set.
 *
 * Recovery
 * --------
 * Cursors are opaque and stateless: the server keeps no cursor state, so a
 * cursor remains valid across restarts and instances until it is rejected.
 * Clients must treat any `CursorError` as non-retryable with the same cursor
 * and restart pagination from the first page (no cursor). Error codes:
 *   - CURSOR_MALFORMED          — cursor is not valid base64url JSON or is
 *                                 missing required fields; restart from page 1.
 *   - CURSOR_VERSION_MISMATCH   — cursor was issued by an incompatible
 *                                 version; restart from page 1.
 *   - CURSOR_COLLECTION_MISMATCH — cursor was issued for a different
 *                                 collection; restart from page 1 using the
 *                                 correct collection.
 * Error messages never echo the raw cursor or payload contents, only the
 * version/collection identifiers needed to diagnose the mismatch.
 */

const CURSOR_VERSION = 1;

class CursorError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'CursorError';
    this.code = code || 'CURSOR_INVALID';
  }
}

function encodeCursor({ createdAt, id, collection, snapshotAt }) {
  const payload = JSON.stringify({ v: CURSOR_VERSION, createdAt, id, collection, snapshotAt });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

function decodeCursor(cursor, expectedCollection) {
  let payload;
  try {
    payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new CursorError('Malformed cursor', 'CURSOR_MALFORMED');
  }

  if (!payload || typeof payload !== 'object') {
    throw new CursorError('Malformed cursor', 'CURSOR_MALFORMED');
  }

  if (payload.v !== CURSOR_VERSION) {
    throw new CursorError(
      `Unsupported cursor version: ${payload.v}. Restart pagination from the first page.`,
      'CURSOR_VERSION_MISMATCH'
    );
  }

  if (payload.collection !== expectedCollection) {
    throw new CursorError(
      `Cursor is for collection "${payload.collection}", expected "${expectedCollection}". Restart pagination from the first page.`,
      'CURSOR_COLLECTION_MISMATCH'
    );
  }

  if (!payload.createdAt || !payload.id || !payload.snapshotAt) {
    throw new CursorError(
      'Cursor missing required fields. Restart pagination from the first page.',
      'CURSOR_MALFORMED'
    );
  }

  return {
    createdAt: payload.createdAt,
    id: payload.id,
    collection: payload.collection,
    snapshotAt: payload.snapshotAt,
  };
}

/**
 * Build the WHERE clause additions for cursor-based pagination.
 *
 * Returns:
 *   snapshotAt  — ISO timestamp; records created after this are excluded
 *   afterCreatedAt / afterId — tie-break position for the next page
 *
 * Passing a falsy cursor starts a new pagination session and mints a fresh
 * `snapshotAt`. Passing a cursor from a previous page preserves that
 * session's `snapshotAt` so the result set stays stable. Throws `CursorError`
 * for malformed, version-mismatched, or collection-mismatched cursors; the
 * caller should surface the error and the client should restart from page 1.
 */
function buildCursorQuery(cursor, collection) {
  if (!cursor) {
    return { snapshotAt: new Date().toISOString(), afterCreatedAt: null, afterId: null };
  }
  const decoded = decodeCursor(cursor, collection);
  return {
    snapshotAt: decoded.snapshotAt,
    afterCreatedAt: decoded.createdAt,
    afterId: decoded.id,
  };
}

/**
 * Given the last item in a result page, produce the next-page cursor.
 * Returns null when there are no more results (or the page is empty), which
 * is the terminal state of the pagination lifecycle.
 *
 * The `snapshotAt` passed here must be the one returned by
 * `buildCursorQuery` for the current page so the boundary is carried forward.
 */
function buildNextCursor({ items, hasMore, collection, snapshotAt }) {
  if (!hasMore || !items || items.length === 0) return null;
  const last = items[items.length - 1];
  return encodeCursor({
    createdAt: last.createdAt instanceof Date ? last.createdAt.toISOString() : last.createdAt,
    id: last.id,
    collection,
    snapshotAt,
  });
}

module.exports = { encodeCursor, decodeCursor, buildCursorQuery, buildNextCursor, CursorError };
