'use strict';

const {
  encodeCursor,
  decodeCursor,
  buildCursorQuery,
  buildNextCursor,
  CursorError,
} = require('./cursorPagination');

const COLLECTION = 'payments';
const SNAP = '2024-01-01T00:00:00.000Z';

describe('encodeCursor / decodeCursor', () => {
  it('round-trips a cursor', () => {
    const cursor = encodeCursor({ createdAt: SNAP, id: 'abc123', collection: COLLECTION, snapshotAt: SNAP });
    const decoded = decodeCursor(cursor, COLLECTION);
    expect(decoded.id).toBe('abc123');
    expect(decoded.collection).toBe(COLLECTION);
  });

  it('throws CURSOR_MALFORMED for garbage input', () => {
    expect(() => decodeCursor('!!!notbase64!!!', COLLECTION)).toThrow(CursorError);
  });

  it('throws CURSOR_MALFORMED for a non-JSON base64 payload', () => {
    const payload = Buffer.from('not-json', 'utf8').toString('base64url');
    expect(() => decodeCursor(payload, COLLECTION)).toThrow(CursorError);
    try {
      decodeCursor(payload, COLLECTION);
    } catch (err) {
      expect(err.code).toBe('CURSOR_MALFORMED');
    }
  });

  it('throws CURSOR_VERSION_MISMATCH for an unsupported cursor version', () => {
    const payload = Buffer.from(
      JSON.stringify({ v: 99, collection: COLLECTION, createdAt: SNAP, id: 'abc123', snapshotAt: SNAP }),
      'utf8'
    ).toString('base64url');
    try {
      decodeCursor(payload, COLLECTION);
      throw new Error('expected decodeCursor to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(CursorError);
      expect(err.code).toBe('CURSOR_VERSION_MISMATCH');
    }
  });

  it('throws CURSOR_MISSING_FIELDS when required fields are absent', () => {
    const payload = Buffer.from(
      JSON.stringify({ v: 1, collection: COLLECTION, snapshotAt: SNAP }),
      'utf8'
    ).toString('base64url');
    try {
      decodeCursor(payload, COLLECTION);
      throw new Error('expected decodeCursor to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(CursorError);
      expect(err.code).toBe('CURSOR_MISSING_FIELDS');
    }
  });

  it('throws CURSOR_COLLECTION_MISMATCH for wrong collection', () => {
    const cursor = encodeCursor({ createdAt: SNAP, id: 'x', collection: 'activity', snapshotAt: SNAP });
    expect(() => decodeCursor(cursor, COLLECTION)).toThrow(CursorError);
    try {
      decodeCursor(cursor, COLLECTION);
    } catch (err) {
      expect(err.code).toBe('CURSOR_COLLECTION_MISMATCH');
    }
  });
});

describe('buildCursorQuery', () => {
  it('returns a fresh snapshotAt when no cursor given', () => {
    const result = buildCursorQuery(null, COLLECTION);
    expect(result.snapshotAt).toBeTruthy();
    expect(result.afterId).toBeNull();
  });

  it('returns decoded fields from a valid cursor', () => {
    const cursor = encodeCursor({ createdAt: SNAP, id: 'xyz', collection: COLLECTION, snapshotAt: SNAP });
    const result = buildCursorQuery(cursor, COLLECTION);
    expect(result.snapshotAt).toBe(SNAP);
    expect(result.afterId).toBe('xyz');
  });

  it('throws for a cross-collection cursor', () => {
    const cursor = encodeCursor({ createdAt: SNAP, id: 'z', collection: 'activity', snapshotAt: SNAP });
    expect(() => buildCursorQuery(cursor, COLLECTION)).toThrow(CursorError);
  });

  it('throws for a malformed cursor', () => {
    expect(() => buildCursorQuery('!!!notbase64!!!', COLLECTION)).toThrow(CursorError);
  });

  it('preserves the snapshotAt across subsequent pages', () => {
    const first = buildCursorQuery(null, COLLECTION);
    const cursor = encodeCursor({
      createdAt: SNAP,
      id: 'abc123',
      collection: COLLECTION,
      snapshotAt: first.snapshotAt,
    });
    const second = buildCursorQuery(cursor, COLLECTION);
    expect(second.snapshotAt).toBe(first.snapshotAt);
    expect(second.afterId).toBe('abc123');
  });
});

describe('buildNextCursor', () => {
  it('returns null when hasMore is false', () => {
    const items = [{ id: '1', createdAt: SNAP }];
    expect(buildNextCursor({ items, hasMore: false, collection: COLLECTION, snapshotAt: SNAP })).toBeNull();
  });

  it('returns null when items is empty', () => {
    expect(buildNextCursor({ items: [], hasMore: true, collection: COLLECTION, snapshotAt: SNAP })).toBeNull();
  });

  it('encodes the last item', () => {
    const items = [
      { id: '1', createdAt: '2024-01-01T00:00:00.000Z' },
      { id: '2', createdAt: '2024-01-02T00:00:00.000Z' },
    ];
    const cursor = buildNextCursor({ items, hasMore: true, collection: COLLECTION, snapshotAt: SNAP });
    expect(cursor).toBeTruthy();
    const decoded = decodeCursor(cursor, COLLECTION);
    expect(decoded.id).toBe('2');
  });

  it('round-trips the last item createdAt and snapshotAt', () => {
    const items = [{ id: 'last', createdAt: '2024-01-02T00:00:00.000Z' }];
    const cursor = buildNextCursor({ items, hasMore: true, collection: COLLECTION, snapshotAt: SNAP });
    const decoded = decodeCursor(cursor, COLLECTION);
    expect(decoded.createdAt).toBe('2024-01-02T00:00:00.000Z');
    expect(decoded.snapshotAt).toBe(SNAP);
    expect(decoded.collection).toBe(COLLECTION);
  });

  it('returns null at the end of results even when hasMore is true but items is empty', () => {
    expect(buildNextCursor({ items: [], hasMore: true, collection: COLLECTION, snapshotAt: SNAP })).toBeNull();
  });
});
