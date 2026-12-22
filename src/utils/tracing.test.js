'use strict';

/**
 * Tests for the OpenTelemetry tracing utility.
 *
 * These tests exercise the public surface of `src/utils/tracing.js`:
 *  - tracing is disabled (no-op) when OTEL_EXPORTER_OTLP_ENDPOINT is unset
 *  - tracing initializes and emits spans when the endpoint is configured
 */

const ORIGINAL_ENV = { ...process.env };

function loadTracing() {
  let mod;
  jest.isolateModules(() => {
    // eslint-disable-next-line global-require
    mod = require('./tracing');
  });
  return mod;
}

describe('tracing utility', () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.resetModules();
    jest.clearAllMocks();
  });

  it('is disabled when OTEL_EXPORTER_OTLP_ENDPOINT is not set', () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

    const tracing = loadTracing();

    expect(tracing.isTracingEnabled()).toBe(false);
    // Starting tracing without an endpoint must be a safe no-op.
    expect(() => tracing.startTracing()).not.toThrow();
    expect(tracing.getTracer()).toBeDefined();
  });

  it('initializes and emits spans when an OTLP endpoint is configured', async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://localhost:4318';
    process.env.OTEL_SERVICE_NAME = 'handsoff-test';

    const tracing = loadTracing();

    expect(tracing.isTracingEnabled()).toBe(true);

    const sdk = tracing.startTracing();
    expect(sdk).toBeTruthy();

    const tracer = tracing.getTracer();
    expect(tracer).toBeDefined();

    const span = tracer.startSpan('test-span');
    expect(span).toBeDefined();
    expect(typeof span.end).toBe('function');
    expect(span.isRecording()).toBe(true);
    span.end();

    // Shut down cleanly so the exporter flushes and timers are cleared.
    await tracing.stopTracing();
  });
});

describe('W3C trace context helpers', () => {
  const VALID_TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
  const VALID_PARENT_ID = '00f067aa0ba902b7';
  const VALID_TRACEPARENT = `00-${VALID_TRACE_ID}-${VALID_PARENT_ID}-01`;

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.resetModules();
    jest.clearAllMocks();
  });

  describe('parseTraceparent', () => {
    it('parses a valid sampled traceparent', () => {
      const tracing = loadTracing();
      const parsed = tracing.parseTraceparent(VALID_TRACEPARENT);

      expect(parsed).toEqual({
        version: '00',
        traceId: VALID_TRACE_ID,
        parentId: VALID_PARENT_ID,
        traceFlags: 0x01,
        sampled: true,
      });
    });

    it('reports sampled=false when the sampled flag is not set', () => {
      const tracing = loadTracing();
      const parsed = tracing.parseTraceparent(
        `00-${VALID_TRACE_ID}-${VALID_PARENT_ID}-00`
      );

      expect(parsed).not.toBeNull();
      expect(parsed.traceFlags).toBe(0x00);
      expect(parsed.sampled).toBe(false);
    });

    it('preserves unknown trace flags bits while exposing the sampled bit', () => {
      const tracing = loadTracing();
      const parsed = tracing.parseTraceparent(
        `00-${VALID_TRACE_ID}-${VALID_PARENT_ID}-03`
      );

      expect(parsed).not.toBeNull();
      expect(parsed.traceFlags).toBe(0x03);
      expect(parsed.sampled).toBe(true);
    });

    it('accepts uppercase hex and normalizes to lowercase', () => {
      const tracing = loadTracing();
      const parsed = tracing.parseTraceparent(
        `00-${VALID_TRACE_ID.toUpperCase()}-${VALID_PARENT_ID.toUpperCase()}-01`
      );

      expect(parsed).not.toBeNull();
      expect(parsed.traceId).toBe(VALID_TRACE_ID);
      expect(parsed.parentId).toBe(VALID_PARENT_ID);
    });

    it('accepts future versions with extra trailing fields', () => {
      const tracing = loadTracing();
      const parsed = tracing.parseTraceparent(
        `01-${VALID_TRACE_ID}-${VALID_PARENT_ID}-01-extra`
      );

      expect(parsed).not.toBeNull();
      expect(parsed.version).toBe('01');
      expect(parsed.traceId).toBe(VALID_TRACE_ID);
    });

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['empty string', ''],
      ['non-string', 42],
      ['too few parts', `00-${VALID_TRACE_ID}-${VALID_PARENT_ID}`],
      ['wrong version length', `0-${VALID_TRACE_ID}-${VALID_PARENT_ID}-01`],
      ['forbidden version ff', `ff-${VALID_TRACE_ID}-${VALID_PARENT_ID}-01`],
      ['short trace id', `00-${VALID_TRACE_ID.slice(1)}-${VALID_PARENT_ID}-01`],
      ['short parent id', `00-${VALID_TRACE_ID}-${VALID_PARENT_ID.slice(1)}-01`],
      ['non-hex trace id', `00-${'z'.repeat(32)}-${VALID_PARENT_ID}-01`],
      ['non-hex parent id', `00-${VALID_TRACE_ID}-${'z'.repeat(16)}-01`],
      ['all-zero trace id', `00-${'0'.repeat(32)}-${VALID_PARENT_ID}-01`],
      ['all-zero parent id', `00-${VALID_TRACE_ID}-${'0'.repeat(16)}-01`],
      ['short flags', `00-${VALID_TRACE_ID}-${VALID_PARENT_ID}-1`],
      ['non-hex flags', `00-${VALID_TRACE_ID}-${VALID_PARENT_ID}-zz`],
    ])('returns null for invalid input: %s', (_label, value) => {
      const tracing = loadTracing();
      expect(tracing.parseTraceparent(value)).toBeNull();
    });
  });

  describe('formatTraceparent', () => {
    it('formats a valid trace context', () => {
      const tracing = loadTracing();
      const formatted = tracing.formatTraceparent({
        traceId: VALID_TRACE_ID,
        parentId: VALID_PARENT_ID,
        traceFlags: 0x01,
      });

      expect(formatted).toBe(VALID_TRACEPARENT);
    });

    it('defaults trace flags to 0 when omitted', () => {
      const tracing = loadTracing();
      const formatted = tracing.formatTraceparent({
        traceId: VALID_TRACE_ID,
        parentId: VALID_PARENT_ID,
      });

      expect(formatted).toBe(`00-${VALID_TRACE_ID}-${VALID_PARENT_ID}-00`);
    });

    it('returns null for invalid trace context input', () => {
      const tracing = loadTracing();
      expect(tracing.formatTraceparent(null)).toBeNull();
      expect(
        tracing.formatTraceparent({
          traceId: 'not-a-trace-id',
          parentId: VALID_PARENT_ID,
          traceFlags: 0x01,
        })
      ).toBeNull();
    });
  });

  describe('parseTracestate', () => {
    it('parses a tracestate header into ordered key/value pairs', () => {
      const tracing = loadTracing();
      const parsed = tracing.parseTracestate('rojo=00f067aa0ba902b7,congo=t61rcWkgMzE');

      expect(parsed).toEqual([
        { key: 'rojo', value: '00f067aa0ba902b7' },
        { key: 'congo', value: 't61rcWkgMzE' },
      ]);
    });

    it('returns an empty list for missing or empty input', () => {
      const tracing = loadTracing();
      expect(tracing.parseTracestate(undefined)).toEqual([]);
      expect(tracing.parseTracestate(null)).toEqual([]);
      expect(tracing.parseTracestate('')).toEqual([]);
    });

    it('skips malformed entries without throwing', () => {
      const tracing = loadTracing();
      const parsed = tracing.parseTracestate('rojo=abc,malformed,=novalue,congo=xyz');

      expect(parsed).toEqual([
        { key: 'rojo', value: 'abc' },
        { key: 'congo', value: 'xyz' },
      ]);
    });
  });

  describe('inject/extract round-trips', () => {
    it('injects and extracts trace context through a carrier', () => {
      const tracing = loadTracing();
      const carrier = {};

      tracing.injectTraceContext(carrier, {
        traceId: VALID_TRACE_ID,
        parentId: VALID_PARENT_ID,
        traceFlags: 0x01,
        tracestate: 'rojo=00f067aa0ba902b7',
      });

      expect(carrier.traceparent).toBe(VALID_TRACEPARENT);
      expect(carrier.tracestate).toBe('rojo=00f067aa0ba902b7');

      const extracted = tracing.extractTraceContext(carrier);
      expect(extracted).toEqual({
        traceId: VALID_TRACE_ID,
        parentId: VALID_PARENT_ID,
        traceFlags: 0x01,
        sampled: true,
        tracestate: 'rojo=00f067aa0ba902b7',
      });
    });

    it('omits tracestate when none is provided', () => {
      const tracing = loadTracing();
      const carrier = {};

      tracing.injectTraceContext(carrier, {
        traceId: VALID_TRACE_ID,
        parentId: VALID_PARENT_ID,
        traceFlags: 0x00,
      });

      expect(carrier.traceparent).toBe(`00-${VALID_TRACE_ID}-${VALID_PARENT_ID}-00`);
      expect(carrier.tracestate).toBeUndefined();

      const extracted = tracing.extractTraceContext(carrier);
      expect(extracted).not.toBeNull();
      expect(extracted.sampled).toBe(false);
      expect(extracted.tracestate).toBeUndefined();
    });

    it('returns null when extracting from a carrier without valid context', () => {
      const tracing = loadTracing();
      expect(tracing.extractTraceContext({})).toBeNull();
      expect(tracing.extractTraceContext({ traceparent: 'garbage' })).toBeNull();
      expect(tracing.extractTraceContext(null)).toBeNull();
    });

    it('does not mutate the carrier when the context is invalid', () => {
      const tracing = loadTracing();
      const carrier = { existing: 'value' };

      tracing.injectTraceContext(carrier, {
        traceId: 'bad',
        parentId: 'bad',
        traceFlags: 0x01,
      });

      expect(carrier).toEqual({ existing: 'value' });
    });
  });

  describe('no-op behavior when tracing is disabled', () => {
    it('inject/extract are safe no-ops without an OTLP endpoint', () => {
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

      const tracing = loadTracing();
      expect(tracing.isTracingEnabled()).toBe(false);

      const carrier = {};
      expect(() =>
        tracing.injectTraceContext(carrier, {
          traceId: VALID_TRACE_ID,
          parentId: VALID_PARENT_ID,
          traceFlags: 0x01,
        })
      ).not.toThrow();
      expect(carrier).toEqual({});

      expect(() => tracing.extractTraceContext(carrier)).not.toThrow();
      expect(tracing.extractTraceContext(carrier)).toBeNull();
    });
  });
});
