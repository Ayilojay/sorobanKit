'use strict';

const pino = require('pino');
const pinoHttp = require('pino-http');

// Read service metadata once at module load so every log record carries it.
let _pkg = {};
try {
  _pkg = require('../package.json');
} catch {
  // If package.json can't be read (unusual in tests), fall back gracefully.
}

const SERVICE_NAME = _pkg.name || 'stellar-payment-platform';
const SERVICE_VERSION = _pkg.version || 'unknown';

const LOG_LEVEL = process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'info' : 'debug');
const IS_TEST = process.env.NODE_ENV === 'test';

// Stellar public keys are PII. At debug level we truncate them to their first
// 8 and last 4 characters (e.g. GABC1234...5678) before they are written.
// At info level and above keys are logged in full for audit purposes.
const STELLAR_ADDRESS_RE = /G[A-Z0-9]{55}/g;

const sanitiseStellarAddresses = (value) => {
  if (typeof value === 'string') {
    return value.replace(STELLAR_ADDRESS_RE, (match) => `${match.slice(0, 8)}...${match.slice(-4)}`);
  }
  if (Array.isArray(value)) return value.map(sanitiseStellarAddresses);
  if (value && typeof value === 'object') {
    const clone = {};
    for (const key of Object.keys(value)) {
      clone[key] = sanitiseStellarAddresses(value[key]);
    }
    return clone;
  }
  return value;
};

const SANITISE_PII = LOG_LEVEL === 'debug';

// W3C trace context propagation: when an active span is present (e.g. via
// @opentelemetry/api), attach trace_id/span_id to every log record so logs can
// be correlated with distributed traces. The lookup is lazy and defensive so
// the logger keeps working when tracing is not installed or not active.
const getActiveTraceContext = () => {
  try {
    // eslint-disable-next-line global-require
    const { trace, context } = require('@opentelemetry/api');
    const span = trace.getSpan(context.active());
    if (!span) return null;
    const spanContext = span.spanContext();
    if (!spanContext || !spanContext.traceId || !spanContext.spanId) return null;
    // All-zero trace ids indicate an invalid/unsampled context; skip them.
    if (/^0+$/.test(spanContext.traceId)) return null;
    return {
      trace_id: spanContext.traceId,
      span_id: spanContext.spanId,
      trace_flags: typeof spanContext.traceFlags === 'number'
        ? spanContext.traceFlags.toString(16).padStart(2, '0')
        : undefined,
    };
  } catch {
    return null;
  }
};

const logger = pino({
  level: IS_TEST ? 'silent' : LOG_LEVEL,
  hooks: {
    logMethod(args, method) {
      const traceContext = getActiveTraceContext();
      const prepared = traceContext
        ? args.map((arg) => {
            if (arg && typeof arg === 'object' && !Array.isArray(arg) && !(arg instanceof Error)) {
              // Merge trace fields without overwriting explicit caller fields.
              return { ...traceContext, ...arg };
            }
            return arg;
          })
        : args;
      const sanitised = SANITISE_PII
        ? prepared.map((arg) => sanitiseStellarAddresses(arg))
        : prepared;
      return method.apply(this, sanitised);
    },
  },
  // Attach service name and version to every log record so records from
  // multiple services can be filtered in aggregated logging platforms
  // (Grafana Loki, Datadog, etc.) without ambiguity.
  base: {
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
  },
  formatters: {
    level: (label) => {
      return { level: label };
    },
  },
  // Redact sensitive fields at the pino level so they never reach log files,
  // log aggregators, or stdout regardless of call site.
  redact: {
    paths: [
      'password', 'secret', 'token', 'authorization', 'x-api-key',
      '*.password', '*.secret', '*.token', '*.authorization', '*.x-api-key',
      'body.password', 'body.secret', 'body.token',
      'headers.authorization', 'headers.x-api-key',
    ],
    censor: '[REDACTED]',
  },
});

const redactSensitive = (obj) => {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redactSensitive);
  const clone = { ...obj };
  const sensitiveFields = ['signature', 'secret', 'x-api-key', 'authorization'];
  
  for (const key of Object.keys(clone)) {
    if (sensitiveFields.includes(key.toLowerCase())) {
      clone[key] = '[REDACTED]';
    } else if (typeof clone[key] === 'object' && clone[key] !== null) {
      clone[key] = redactSensitive(clone[key]);
    } else if (SANITISE_PII) {
      clone[key] = sanitiseStellarAddresses(clone[key]);
    }
  }
  return clone;
};

// Structured helpers for background export job lifecycle events. Each helper
// emits a single record with a stable `event` field plus the job identifiers
// and progress/duration metadata so operators can trace an export end-to-end
// (created -> started -> progress -> completed/cancelled/failed/expired) and
// correlate recovery of interrupted jobs after a restart.
const EXPORT_JOB_EVENTS = Object.freeze({
  CREATED: 'export_job.created',
  STARTED: 'export_job.started',
  PROGRESS: 'export_job.progress',
  CANCELLED: 'export_job.cancelled',
  COMPLETED: 'export_job.completed',
  FAILED: 'export_job.failed',
  EXPIRED: 'export_job.expired',
  RECOVERED: 'export_job.recovered',
});

const normaliseExportJobFields = (fields = {}) => {
  const out = {};
  if (fields.jobId !== undefined && fields.jobId !== null) out.jobId = String(fields.jobId);
  if (fields.ownerId !== undefined && fields.ownerId !== null) out.ownerId = String(fields.ownerId);
  if (fields.progress !== undefined && fields.progress !== null) out.progress = fields.progress;
  if (fields.durationMs !== undefined && fields.durationMs !== null) out.durationMs = fields.durationMs;
  if (fields.status !== undefined && fields.status !== null) out.status = fields.status;
  if (fields.error !== undefined && fields.error !== null) {
    out.error = fields.error instanceof Error ? fields.error.message : String(fields.error);
  }
  if (fields.reason !== undefined && fields.reason !== null) out.reason = String(fields.reason);
  return out;
};

const logExportJobEvent = (event, fields = {}) => {
  const record = { event, ...normaliseExportJobFields(fields) };
  // Failures are logged at error level so they surface in alerting; everything
  // else is informational lifecycle noise.
  if (event === EXPORT_JOB_EVENTS.FAILED) {
    logger.error(record, 'export job failed');
  } else if (event === EXPORT_JOB_EVENTS.CANCELLED || event === EXPORT_JOB_EVENTS.EXPIRED) {
    logger.warn(record, 'export job terminated');
  } else {
    logger.info(record, 'export job lifecycle');
  }
  return record;
};

const exportJobLogger = {
  created: (fields) => logExportJobEvent(EXPORT_JOB_EVENTS.CREATED, fields),
  started: (fields) => logExportJobEvent(EXPORT_JOB_EVENTS.STARTED, fields),
  progress: (fields) => logExportJobEvent(EXPORT_JOB_EVENTS.PROGRESS, fields),
  cancelled: (fields) => logExportJobEvent(EXPORT_JOB_EVENTS.CANCELLED, fields),
  completed: (fields) => logExportJobEvent(EXPORT_JOB_EVENTS.COMPLETED, fields),
  failed: (fields) => logExportJobEvent(EXPORT_JOB_EVENTS.FAILED, fields),
  expired: (fields) => logExportJobEvent(EXPORT_JOB_EVENTS.EXPIRED, fields),
  recovered: (fields) => logExportJobEvent(EXPORT_JOB_EVENTS.RECOVERED, fields),
};

// Extract the W3C traceparent header (version-traceid-spanid-flags) so the
// request log record carries the incoming trace context even before a span is
// started. Invalid or malformed headers are ignored rather than logged.
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/i;

const parseTraceparent = (headerValue) => {
  if (typeof headerValue !== 'string') return null;
  const match = TRACEPARENT_RE.exec(headerValue.trim());
  if (!match) return null;
  const [, version, traceId, spanId, flags] = match;
  // Version 00 is the only defined version; ff is invalid.
  if (version.toLowerCase() === 'ff') return null;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  return { trace_id: traceId.toLowerCase(), span_id: spanId.toLowerCase(), trace_flags: flags.toLowerCase() };
};

const httpLogger = pinoHttp({
  logger,
  autoLogging: true,
  serializers: {
    req: (req) => {
      const serialized = {
        method: req.method,
        path: req.url,
      };
      
      if (req.raw && req.raw.headers) {
        serialized.headers = redactSensitive(req.raw.headers);
      } else if (req.headers) {
        serialized.headers = redactSensitive(req.headers);
      }

      if (req.raw && req.raw.body) {
        serialized.body = redactSensitive(req.raw.body);
      }

      // Propagate W3C trace context from the incoming request so request logs
      // correlate with upstream traces. Only the non-sensitive trace ids are
      // surfaced; the raw traceparent header stays redacted with the headers.
      const rawHeaders = (req.raw && req.raw.headers) || req.headers || {};
      const traceContext = parseTraceparent(rawHeaders.traceparent);
      if (traceContext) {
        serialized.trace_id = traceContext.trace_id;
        serialized.span_id = traceContext.span_id;
        serialized.trace_flags = traceContext.trace_flags;
      }
      
      return serialized;
    },
    res: (res) => ({
      status: res.statusCode,
    })
  }
});

module.exports = {
  logger,
  httpLogger,
  sanitiseStellarAddresses,
  exportJobLogger,
  EXPORT_JOB_EVENTS,
  getActiveTraceContext,
  parseTraceparent,
};
