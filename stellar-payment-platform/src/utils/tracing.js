const { NodeSDK } = require('@opentelemetry/sdk-node');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const { ZipkinExporter } = require('@opentelemetry/exporter-zipkin');
const { PrismaInstrumentation } = require('@prisma/instrumentation');
const { trace, context, propagation, SpanKind, SpanStatusCode } = require('@opentelemetry/api');
const { W3CTraceContextPropagator } = require('@opentelemetry/core');

const SERVICE_NAME = 'stellar-tags-api';
const TRACEPARENT_HEADER = 'traceparent';
const TRACESTATE_HEADER = 'tracestate';

// W3C traceparent: version-traceid-parentid-traceflags
// version: 2 hex chars, traceid: 32 hex chars, parentid: 16 hex chars, traceflags: 2 hex chars
const TRACEPARENT_REGEX = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-(.*))?$/i;
const INVALID_TRACE_ID = '0'.repeat(32);
const INVALID_SPAN_ID = '0'.repeat(16);

function isTracingEnabled() {
  return Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT);
}

let sdk = null;

if (isTracingEnabled()) {
  sdk = new NodeSDK({
    traceExporter: new ZipkinExporter({
      url: process.env.ZIPKIN_ENDPOINT || 'http://localhost:9411/api/v2/spans',
      serviceName: SERVICE_NAME,
    }),
    instrumentations: [
      getNodeAutoInstrumentations({
        // We are tracing Express, HTTP, and Prisma out-of-the-box
        '@opentelemetry/instrumentation-express': { enabled: true },
        '@opentelemetry/instrumentation-http': { enabled: true },
      }),
      new PrismaInstrumentation(),
    ],
  });

  // Ensure W3C trace context propagation is the active propagator.
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  sdk.start();

  process.on('SIGTERM', () => {
    sdk
      .shutdown()
      .then(() => console.log('Tracing terminated'))
      .catch((error) => console.log('Error terminating tracing', error))
      .finally(() => process.exit(0));
  });
}

/**
 * Parse and validate a W3C traceparent header value.
 * Returns null when the header is missing, malformed, or uses an invalid
 * all-zero trace/span id or an unsupported version.
 *
 * @param {string|undefined|null} header
 * @returns {{ traceId: string, parentId: string, traceFlags: number, sampled: boolean } | null}
 */
function parseTraceparent(header) {
  if (typeof header !== 'string') {
    return null;
  }
  const value = header.trim();
  if (!value) {
    return null;
  }
  const match = TRACEPARENT_REGEX.exec(value);
  if (!match) {
    return null;
  }
  const version = match[1].toLowerCase();
  const traceId = match[2].toLowerCase();
  const parentId = match[3].toLowerCase();
  const traceFlags = parseInt(match[4], 16);

  // Version 0xff is forbidden by the W3C spec; version 0x00 has no extra fields.
  if (version === 'ff') {
    return null;
  }
  if (version === '00' && match[5] !== undefined) {
    return null;
  }
  // All-zero trace id or parent id are invalid.
  if (traceId === INVALID_TRACE_ID || parentId === INVALID_SPAN_ID) {
    return null;
  }

  return {
    traceId,
    parentId,
    traceFlags,
    sampled: (traceFlags & 0x01) === 0x01,
  };
}

/**
 * Parse and validate a W3C tracestate header value.
 * Returns an empty string when the header is missing or malformed.
 *
 * @param {string|undefined|null} header
 * @returns {string}
 */
function parseTracestate(header) {
  if (typeof header !== 'string') {
    return '';
  }
  const value = header.trim();
  if (!value) {
    return '';
  }
  // Basic structural validation: comma-separated key=value pairs, max 32 members.
  const members = value.split(',').map((m) => m.trim()).filter(Boolean);
  if (members.length === 0 || members.length > 32) {
    return '';
  }
  const valid = members.every((member) => {
    const eq = member.indexOf('=');
    if (eq <= 0 || eq === member.length - 1) {
      return false;
    }
    const key = member.slice(0, eq).trim();
    const val = member.slice(eq + 1).trim();
    return key.length > 0 && val.length > 0;
  });
  return valid ? members.join(',') : '';
}

/**
 * Extract trace context from inbound headers (HTTP request, queue message, etc.).
 * Returns a context carrying the remote span context when a valid traceparent
 * is present, otherwise the current context.
 *
 * @param {Record<string, string|string[]|undefined>} headers
 * @returns {import('@opentelemetry/api').Context}
 */
function extractTraceContext(headers) {
  if (!isTracingEnabled() || !headers || typeof headers !== 'object') {
    return context.active();
  }

  const normalized = {};
  for (const [key, val] of Object.entries(headers)) {
    if (val === undefined || val === null) {
      continue;
    }
    const lower = key.toLowerCase();
    if (lower === TRACEPARENT_HEADER || lower === TRACESTATE_HEADER) {
      normalized[lower] = Array.isArray(val) ? val[0] : String(val);
    }
  }

  const parsed = parseTraceparent(normalized[TRACEPARENT_HEADER]);
  if (!parsed) {
    return context.active();
  }

  const tracestate = parseTracestate(normalized[TRACESTATE_HEADER]);
  const carrier = {
    traceparent: `${'00'}-${parsed.traceId}-${parsed.parentId}-${parsed.traceFlags.toString(16).padStart(2, '0')}`,
  };
  if (tracestate) {
    carrier.tracestate = tracestate;
  }

  return propagation.extract(context.active(), carrier);
}

/**
 * Inject the active trace context into outbound headers (HTTP call, queue job).
 * Mutates and returns the provided headers object. Never logs header values.
 *
 * @param {Record<string, string>} [headers]
 * @returns {Record<string, string>}
 */
function injectTraceContext(headers = {}) {
  if (!isTracingEnabled()) {
    return headers;
  }
  const carrier = {};
  propagation.inject(context.active(), carrier);
  if (carrier.traceparent) {
    headers[TRACEPARENT_HEADER] = carrier.traceparent;
  }
  if (carrier.tracestate) {
    headers[TRACESTATE_HEADER] = carrier.tracestate;
  }
  return headers;
}

/**
 * Run a function within a span that continues an inbound trace context when
 * available, or starts a new root span otherwise.
 *
 * @template T
 * @param {string} name
 * @param {Record<string, string|string[]|undefined>} [headers]
 * @param {(span: import('@opentelemetry/api').Span) => T | Promise<T>} fn
 * @param {{ kind?: import('@opentelemetry/api').SpanKind, attributes?: Record<string, string|number|boolean> }} [options]
 * @returns {T | Promise<T>}
 */
function withSpan(name, headers, fn, options = {}) {
  if (typeof headers === 'function') {
    fn = headers;
    headers = undefined;
    options = {};
  }

  if (!isTracingEnabled()) {
    return fn(undefined);
  }

  const tracer = trace.getTracer(SERVICE_NAME);
  const parentContext = headers ? extractTraceContext(headers) : context.active();
  const span = tracer.startSpan(name, {
    kind: options.kind || SpanKind.INTERNAL,
    attributes: options.attributes,
  }, parentContext);

  const activeContext = trace.setSpan(parentContext, span);

  return context.with(activeContext, () => {
    try {
      const result = fn(span);
      if (result && typeof result.then === 'function') {
        return result
          .then((value) => {
            span.setStatus({ code: SpanStatusCode.OK });
            span.end();
            return value;
          })
          .catch((error) => {
            span.recordException(error);
            span.setStatus({
              code: SpanStatusCode.ERROR,
              message: error && error.message ? error.message : 'error',
            });
            span.end();
            throw error;
          });
      }
      span.setStatus({ code: SpanStatusCode.OK });
      span.end();
      return result;
    } catch (error) {
      span.recordException(error);
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error && error.message ? error.message : 'error',
      });
      span.end();
      throw error;
    }
  });
}

/**
 * Express middleware that extracts W3C trace context from inbound requests and
 * runs the remainder of the request within a continued span.
 *
 * @returns {import('express').RequestHandler}
 */
function tracingMiddleware() {
  return (req, res, next) => {
    if (!isTracingEnabled()) {
      return next();
    }
    const tracer = trace.getTracer(SERVICE_NAME);
    const parentContext = extractTraceContext(req.headers);
    const span = tracer.startSpan(`${req.method} ${req.path}`, {
      kind: SpanKind.SERVER,
      attributes: {
        'http.method': req.method,
        'http.route': req.path,
      },
    }, parentContext);

    const activeContext = trace.setSpan(parentContext, span);
    req.traceContext = activeContext;

    context.with(activeContext, () => {
      res.on('finish', () => {
        span.setAttribute('http.status_code', res.statusCode);
        span.setStatus({
          code: res.statusCode >= 500 ? SpanStatusCode.ERROR : SpanStatusCode.OK,
        });
        span.end();
      });
      next();
    });
  };
}

module.exports = {
  isTracingEnabled,
  parseTraceparent,
  parseTracestate,
  extractTraceContext,
  injectTraceContext,
  withSpan,
  tracingMiddleware,
  TRACEPARENT_HEADER,
  TRACESTATE_HEADER,
};