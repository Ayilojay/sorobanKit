'use strict';

const {
  parsePagination,
  paginatedResponse,
  encodeCursor,
  decodeCursor,
  parseCursorQuery,
  keysetWhereDesc,
  paginateByKeyset,
  cursorPaginatedResponse,
} = require('../src/pagination');

describe('offset pagination (legacy)', () => {
  test('parsePagination computes skip from page and limit', () => {
    expect(parsePagination({ page: '3', limit: '10' })).toEqual({ page: 3, limit: 10, skip: 20 });
  });

  test('paginatedResponse keeps its historical shape', () => {
    expect(paginatedResponse(['a'], 21, { page: 2, limit: 10 })).toMatchObject({
      data: ['a'],
      totalCount: 21,
      totalPages: 3,
      currentPage: 2,
      meta: { total: 21, page: 2, limit: 10, totalPages: 3 },
    });
  });
});

describe('cursor encoding', () => {
  test('round-trips a sort-key tuple', () => {
    const point = { createdAt: '2026-08-24T00:00:00.000Z', username: 'alice' };
    expect(decodeCursor(encodeCursor(point))).toEqual(point);
  });

  test('normalises Date objects to ISO strings', () => {
    const date = new Date('2026-08-24T12:34:56.000Z');
    const decoded = decodeCursor(encodeCursor({ createdAt: date, username: 'bob' }));
    expect(decoded).toEqual({ createdAt: '2026-08-24T12:34:56.000Z', username: 'bob' });
  });

  test.each([
    ['garbage text', 'not-a-cursor'],
    ['an empty string', ''],
    ['a valid b64 payload with the wrong version', Buffer.from(JSON.stringify(['v0', {}]), 'utf8').toString('base64url')],
    ['a non-object payload', Buffer.from(JSON.stringify(['v1', 42]), 'utf8').toString('base64url')],
    ['a payload missing the username', Buffer.from(JSON.stringify(['v1', { createdAt: '2026-08-24T00:00:00.000Z' }]), 'utf8').toString('base64url')],
    ['a payload with an unparsable timestamp', Buffer.from(JSON.stringify(['v1', { createdAt: 'whenever', username: 'alice' }]), 'utf8').toString('base64url')],
  ])('rejects %s', (_label, bad) => {
    expect(decodeCursor(bad)).toBeNull();
  });
});

describe('parseCursorQuery', () => {
  test('returns no cursor and no error when the parameter is absent', () => {
    expect(parseCursorQuery({})).toEqual({ limit: 10, cursor: null, invalid: false });
  });

  test('treats a blank cursor as absent', () => {
    expect(parseCursorQuery({ cursor: '   ' })).toMatchObject({ cursor: null, invalid: false });
  });

  test('decodes a valid cursor and honours its limit', () => {
    const cursor = encodeCursor({ createdAt: '2026-01-01T00:00:00.000Z', username: 'zoe' });
    const parsed = parseCursorQuery({ cursor, limit: '25' });
    expect(parsed.limit).toBe(25);
    expect(parsed.cursor).toEqual({ createdAt: '2026-01-01T00:00:00.000Z', username: 'zoe' });
    expect(parsed.invalid).toBe(false);
  });

  test('flags an unparseable cursor instead of throwing', () => {
    expect(parseCursorQuery({ cursor: '@@@' })).toMatchObject({ cursor: null, invalid: true });
  });

  test('clamps the limit like the offset path does', () => {
    expect(parseCursorQuery({ limit: '1000' }).limit).toBe(100);
    expect(parseCursorQuery({ limit: '-5' }).limit).toBe(1);
    expect(parseCursorQuery({ limit: 'abc' }).limit).toBe(10);
  });
});

describe('keysetWhereDesc', () => {
  test('selects strictly older rows, with ties broken by username', () => {
    const where = keysetWhereDesc({ createdAt: '2026-05-05T05:05:05.000Z', username: 'mia' });
    const ts = new Date('2026-05-05T05:05:05.000Z');
    expect(where).toEqual({
      OR: [
        { createdAt: { lt: ts } },
        { AND: [{ createdAt: { equals: ts } }, { username: { lt: 'mia' } }] },
      ],
    });
  });
});

describe('paginateByKeyset', () => {
  const row = (n) => ({ createdAt: new Date(2026, 0, n), username: `user${n}` });

  test('trims the over-fetch row and emits nextCursor when more pages exist', () => {
    const candidates = [row(9), row(8), row(7)];
    const result = paginateByKeyset(candidates, 2);
    expect(result.rows).toEqual([row(9), row(8)]);
    expect(result.hasMore).toBe(true);
    expect(decodeCursor(result.nextCursor)).toEqual({
      createdAt: new Date(2026, 0, 8).toISOString(),
      username: 'user8',
    });
  });

  test('reports no continuation on the final page', () => {
    const result = paginateByKeyset([row(2)], 2);
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
    expect(result.rows).toHaveLength(1);
  });

  test('handles an empty result set', () => {
    const result = paginateByKeyset([], 5);
    expect(result).toEqual({ rows: [], hasMore: false, nextCursor: null });
  });
});

describe('cursorPaginatedResponse', () => {
  test('exposes nextCursor both at the top level and in meta', () => {
    const body = cursorPaginatedResponse(['x'], { limit: 10, nextCursor: 'cur', hasMore: true });
    expect(body).toEqual({
      data: ['x'],
      meta: { limit: 10, nextCursor: 'cur', hasMore: true },
      nextCursor: 'cur',
      hasMore: true,
    });
  });
});

describe('cursor pagination lifecycle', () => {
  // A tiny in-memory stand-in for the keyset query: rows are ordered by
  // createdAt DESC, username DESC, matching keysetWhereDesc.
  const dataset = [
    { createdAt: new Date('2026-01-03T00:00:00.000Z'), username: 'carol' },
    { createdAt: new Date('2026-01-02T00:00:00.000Z'), username: 'bob' },
    { createdAt: new Date('2026-01-02T00:00:00.000Z'), username: 'alice' },
    { createdAt: new Date('2026-01-01T00:00:00.000Z'), username: 'dave' },
  ];

  const compare = (a, b) => {
    const ta = new Date(a.createdAt).getTime();
    const tb = new Date(b.createdAt).getTime();
    if (ta !== tb) return tb - ta;
    return a.username < b.username ? 1 : a.username > b.username ? -1 : 0;
  };

  const fetchPage = (query) => {
    const { limit, cursor, invalid } = parseCursorQuery(query);
    if (invalid) return { limit, cursor, invalid, page: null };
    const sorted = [...dataset].sort(compare);
    const start = cursor
      ? sorted.findIndex((r) => compare(r, cursor) > 0)
      : 0;
    const candidates = start === -1 ? [] : sorted.slice(start, start + limit + 1);
    const { rows, hasMore, nextCursor } = paginateByKeyset(candidates, limit);
    return { limit, cursor, invalid, page: cursorPaginatedResponse(rows, { limit, nextCursor, hasMore }) };
  };

  test('first page starts at the newest row and returns a continuation cursor', () => {
    const { page } = fetchPage({ limit: '2' });
    expect(page.data.map((r) => r.username)).toEqual(['carol', 'bob']);
    expect(page.hasMore).toBe(true);
    expect(page.meta.nextCursor).toBe(page.nextCursor);
    expect(decodeCursor(page.nextCursor)).toEqual({
      createdAt: '2026-01-02T00:00:00.000Z',
      username: 'bob',
    });
  });

  test('next page resumes strictly after the cursor and breaks ties by username', () => {
    const first = fetchPage({ limit: '2' }).page;
    const second = fetchPage({ limit: '2', cursor: first.nextCursor }).page;
    expect(second.data.map((r) => r.username)).toEqual(['alice', 'dave']);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();
  });

  test('end of results is signalled by hasMore=false and a null cursor', () => {
    const first = fetchPage({ limit: '2' }).page;
    const second = fetchPage({ limit: '2', cursor: first.nextCursor }).page;
    const third = fetchPage({ limit: '2', cursor: second.nextCursor }).page;
    expect(third.data).toEqual([]);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();
  });

  test('a malformed cursor is flagged invalid and yields no page', () => {
    const result = fetchPage({ cursor: 'not-a-cursor' });
    expect(result.invalid).toBe(true);
    expect(result.cursor).toBeNull();
    expect(result.page).toBeNull();
  });

  test('a blank cursor is treated as absent and restarts from the first page', () => {
    const result = fetchPage({ cursor: '   ', limit: '2' });
    expect(result.invalid).toBe(false);
    expect(result.cursor).toBeNull();
    expect(result.page.data.map((r) => r.username)).toEqual(['carol', 'bob']);
  });

  test('limit is clamped on the cursor path', () => {
    expect(fetchPage({ limit: '1000' }).limit).toBe(100);
    expect(fetchPage({ limit: '0' }).limit).toBe(1);
    expect(fetchPage({ limit: 'abc' }).limit).toBe(10);
  });

  test('recovery: dropping the cursor restarts pagination from the beginning', () => {
    const first = fetchPage({ limit: '2' }).page;
    const second = fetchPage({ limit: '2', cursor: first.nextCursor }).page;
    expect(second.data.map((r) => r.username)).toEqual(['alice', 'dave']);

    // Client lost its cursor (or it was rejected as invalid) and restarts.
    const restarted = fetchPage({ limit: '2' });
    expect(restarted.invalid).toBe(false);
    expect(restarted.page.data.map((r) => r.username)).toEqual(['carol', 'bob']);
    expect(restarted.page.nextCursor).toBe(first.nextCursor);
  });

  test('legacy offset pagination is unaffected by the cursor path', () => {
    expect(parsePagination({ page: '1', limit: '2' })).toEqual({ page: 1, limit: 2, skip: 0 });
    expect(paginatedResponse(['a', 'b'], 4, { page: 1, limit: 2 })).toMatchObject({
      data: ['a', 'b'],
      totalCount: 4,
      totalPages: 2,
      currentPage: 1,
    });
  });
});
