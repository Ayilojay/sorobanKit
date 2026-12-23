require("./src/utils/tracing");
require("./config/envCheck");
const express = require("express");
const pinoHttp = require("pino-http");
const cors = require("cors");
const swaggerJsdoc = require("swagger-jsdoc");
const swaggerUi = require("swagger-ui-express");
const { securityMiddleware } = require("./src/middleware/security");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const { RedisStore } = require("rate-limit-redis");
const { createClient } = require("redis");
const { prisma, isPrismaConnectionError } = require("./prismaClient");
const { scheduleCleanupJob } = require("./src/cleanup-cron");
const { scheduleSoftDeletePurgeJob } = require("./src/soft-delete-purge-cron");
const { schedulePoolMonitoring } = require("./src/db-pool-monitor");
const { correlationId } = require("./middleware/correlation");
const { idempotencyMiddleware } = require("./middleware/idempotency");
const Filter = require("bad-words");
const dotenv = require("dotenv");
const timeout = require("connect-timeout");
const compression = require("compression");
const { verifyMultiSignerThreshold } = require("./src/multisigner-verifier");
const { poolGet, poolRun, poolAll } = require("./src/db");
const { logger, httpLogger } = require("./src/logger");
const xss = require("xss");
const { Keypair, StrKey } = require("@stellar/stellar-sdk");
const {
  metricsMiddleware,
  getMetrics,
  getContentType,
  setMetricsSources,
} = require("./src/metrics");
const { validateSchema } = require("./src/middleware/validateSchema");
const {
  buildErrorHandler,
  notFoundHandler,
} = require("./src/middleware/errorHandler");
const { ApiError, errorBody } = require("./src/errors");
const { requireJson } = require("./src/middleware/requireJson");
const { bodySizeLimit } = require("./src/middleware/bodyLimit");
const {
  apiKeyAuthentication,
  apiKeyScopeMiddleware,
  getRequestApiKey,
} = require("./src/middleware/apiKeyAuth");
const { apiVersion } = require("./src/middleware/apiVersion");
const { deprecationMiddleware } = require("./src/middleware/deprecation");
const {
  registerBodySchema,
  federationQuerySchema,
  lookupQuerySchema,
  usersQuerySchema,
} = require("./src/schemas");
const Sentry = require("@sentry/node");
const {
  ACTIVITY_ACTIONS,
  recordActivity,
} = require("./src/services/activityService");
const {
  lookupCached,
  federationNameKey,
  federationIdKey,
  federationLookupCached,
  invalidateFederationCache,
} = require("./src/cache");
const {
  paginatedResponse,
  parsePagination,
  parseCursorQuery,
  keysetWhereDesc,
  paginateByKeyset,
  cursorPaginatedResponse,
} = require("./src/pagination");
const {
  normalizeNameTag,
  validateMemo,
  RESERVED_NAMES,
  MAX_USERNAMES_PER_ADDRESS,
  PRIMARY_USERNAME_ORDER,
  USER_DATABASE,
  shouldFallbackToLocalRegistry,
} = require("./src/utils");
const { getCachedApprovedOrigins } = require("./src/originCache");
const { setShuttingDown } = require("./src/shutdownState");
const {
  parseTrustedProxies,
  configureTrustProxy,
  getClientIp,
} = require("./src/utils/trustedProxy");

dotenv.config();

// #295 — Only report to Sentry when a DSN is configured, so local/dev/test
// runs without SENTRY_DSN never try to reach out to Sentry.
if (process.env.SENTRY_DSN) {
  Sentry.init({ dsn: process.env.SENTRY_DSN });
}

const app = express();

const swaggerOptions = {
  definition: {
    openapi: "3.0.0",
    info: {
      title: "Stellar Tags API",
      version: "1.0.0",
      description: "API for Stellar Tags",
    },
    servers: [
      {
        url: "http://localhost:5000",
      },
    ],
  },
  apis: ["./server.js", "./src/routes/v1/*.js"],
};
const swaggerSpec = swaggerJsdoc(swaggerOptions);
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));

// #31 — Attach a correlation ID to every request before anything else runs so
// all downstream middleware, handlers and logs can reference the same trace.
app.use(correlationId);

// Extract inbound trace context before downstream middleware or handlers run.
app.use((req, res, next) => {
  try {
    const { extractTraceContext } = require("./src/utils/tracing");
    const ctx = extractTraceContext(req.headers || {});
    if (ctx) {
      req.traceContext = ctx;
      if (ctx.traceId) req.traceId = ctx.traceId;
      if (ctx.spanId) req.spanId = ctx.spanId;
      if (ctx.traceparent) res.setHeader("traceparent", ctx.traceparent);
    }
  } catch (err) {
    logger.warn({ err }, "Failed to extract inbound trace context");
  }
  next();
});

app.use(pinoHttp({ logger, autoLogging: false })); // Use autoLogging: false if you want custom logs, or true if you want everything. PR says "Logs incoming HTTP requests", so let's enable it (default is true).
app.disable("x-powered-by");
// #642 — Validate TRUSTED_PROXIES before any client-IP-dependent middleware
// (rate limiting, audit logging) runs. Default is to trust nothing, so
// X-Forwarded-For / Forwarded headers are ignored unless the immediate socket
// peer matches a configured proxy address or CIDR range.
const trustedProxyConfig = parseTrustedProxies(process.env.TRUSTED_PROXIES);
configureTrustProxy(app, trustedProxyConfig);
app.use(securityMiddleware);

app.use(timeout("10s"));
app.use((err, req, res, next) => {
  if (req.timedout) {
    logger.error(err, `[Correlation ID: ${req.correlationId}] Request Timeout`);
    return next(new ApiError("SERVICE_UNAVAILABLE", undefined, { cause: err }));
  }
  next(err);
});

app.set("query parser", "simple");
const PORT = process.env.PORT || 5000;
const STELLAR_TAG_DOMAIN = process.env.STELLAR_TAG_DOMAIN;

const envOrigins = process.env.CORS_ALLOWED_ORIGINS
  ? process.env.CORS_ALLOWED_ORIGINS.split(",").map((o) => o.trim())
  : [];

const allowedOrigins = [
  "http://localhost:5173",
  "http://localhost:3000",
  "https://stellar-tags.vercel.app",
  STELLAR_TAG_DOMAIN,
  process.env.VITE_API_BASE,
  ...envOrigins,
].filter(Boolean);

const corsOptions = {
  origin: async (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    try {
      const approvedOrigins = await getCachedApprovedOrigins(redisClient, () =>
        prisma.approvedOrigin
          .findMany({ select: { origin: true } })
          .then((rows) => rows.map((row) => row.origin)),
      );
      if (approvedOrigins && approvedOrigins.includes(origin)) {
        return callback(null, true);
      }
    } catch (err) {
      logger.error(
        err,
        "Failed to validate CORS origin against approved origins",
      );
    }
    return callback(new Error("Not allowed by CORS"));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Api-Key"],
  credentials: true,
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));

// Apply metrics middleware to track all HTTP requests
app.use(metricsMiddleware);

const REDIS_RETRY_MAX = 5;
const REDIS_RETRY_BASE_DELAY_MS = 500;

const redisClient = process.env.REDIS_URL
  ? createClient({
      url: process.env.REDIS_URL,
      socket: {
        reconnectStrategy(retries, cause) {
          if (retries >= REDIS_RETRY_MAX) {
            logger.error(
              { cause },
              `Redis connection failed after ${REDIS_RETRY_MAX} retries`,
            );
            return new Error(
              `Redis connection failed after ${REDIS_RETRY_MAX} retries`,
            );
          }
          const delay = Math.min(
            2 ** retries * REDIS_RETRY_BASE_DELAY_MS,
            10000,
          );
          logger.warn(
            { cause },
            `Redis connection attempt ${retries + 1} failed, retrying in ${delay}ms...`,
          );
          return delay;
        },
      },
    })
  : null;
if (redisClient) {
  redisClient.on("error", (err) => logger.error(err, "Redis client error:"));
  redisClient
    .connect()
    .catch((err) => logger.error(err, "Redis connection error:"));
}

setMetricsSources({ prisma, redisClient });

const v1Router = require("./src/routes/v1")(redisClient);
const v2Router = require("./src/routes/v2")(redisClient);

// #177 — Tiered rate limiting. Authenticated integrators presenting a valid
// X-Api-Key get a higher ceiling than anonymous clients, so a single bot from
// one IP cannot exhaust the shared anonymous pool and deny service to others.
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_AUTHENTICATED =
  parseInt(process.env.RATE_LIMIT_AUTHENTICATED, 10) || 1000;
const RATE_LIMIT_ANONYMOUS =
  parseInt(process.env.RATE_LIMIT_ANONYMOUS, 10) || 100;

const limiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  // The effective limit depends on the tier; resolved per request below.
  max: (req) =>
    req.apiKeyRecord ? RATE_LIMIT_AUTHENTICATED : RATE_LIMIT_ANONYMOUS,
  // Use Redis-backed store when available
  store: redisClient
    ? new RedisStore({
        sendCommand: (...args) => redisClient.sendCommand(args),
      })
    : undefined,
  // Return the standard RateLimit-* headers only
  standardHeaders: true,
  legacyHeaders: true,
  message: errorBody(
    "RATE_LIMITED",
    "Too many requests, please try again later.",
  ),
  // Prometheus scrapes /metrics on a fixed interval from a single address, so
  // counting those scrapes against the shared quota would 429 the scraper.
  skip: (req) => req.path === "/metrics",
  // Key by tier + identifier so the authenticated and anonymous pools are
  // isolated from one another. Authenticated requests are keyed by API key;
  // anonymous requests fall back to the client IP, which is only derived from
  // forwarding headers when the socket peer is a validated trusted proxy.
  keyGenerator: (req /*, res */) => {
    try {
      if (req.apiKeyRecord) {
        return `auth:${req.apiKeyRecord.id || getRequestApiKey(req)}`;
      }
      return `anon:${getClientIp(req, trustedProxyConfig)}`;
    } catch (err) {
      // On error, fall back to the socket peer so rate limiting still works
      return `anon:${getClientIp(req, trustedProxyConfig)}`;
    }
  },
  // #177 — Include Retry-After on 429 responses so clients know when to retry.
  handler: (req, res, next, options) => {
    const retryAfter = Math.max(
      1,
      Math.ceil((options.windowMs || RATE_LIMIT_WINDOW_MS) / 1000),
    );
    res.set("Retry-After", String(retryAfter));
    res.status(options.statusCode).json(options.message);
  },
});

// Per-IP limiter specifically for sensitive, unauthenticated endpoints.
// Keys strictly by client IP so brute-force/spam from a single source is
// blocked regardless of how many account ids are rotated in the payload.
const ipLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  store: redisClient
    ? new RedisStore({
        sendCommand: (...args) => redisClient.sendCommand(args),
      })
    : undefined,
  standardHeaders: true,
  legacyHeaders: true,
  message: errorBody(
    "RATE_LIMITED",
    "Too many requests, please try again later.",
  ),
  keyGenerator: (req) => getClientIp(req, trustedProxyConfig),
});

app.use(cors(corsOptions));

// #588 — Per-route request body size limits. A single JSON parser enforces a
// cap that depends on the endpoint type (auth 1kb / standard 10kb / bulk 100kb)
// instead of the previous uniform 10kb, and answers oversized payloads with 413.
app.use(bodySizeLimit);

// Authenticate supplied API keys and enforce route scopes before applying
// the corresponding authenticated request limit.
app.use(apiKeyAuthentication);
app.use(apiKeyScopeMiddleware);
app.use(limiter);
const isPrimitive = (v) =>
  v === null || v === undefined || typeof v !== "object";

const rejectNestedObjects = (req, res, next) => {
  const sources = [req.query, req.body];
  for (const source of sources) {
    if (source && typeof source === "object") {
      for (const val of Object.values(source)) {
        if (!isPrimitive(val)) {
          // Responds directly rather than delegating, so the middleware stays
          // usable on its own — the same way validateSchema behaves.
          return res
            .status(400)
            .json(
              errorBody(
                "INVALID_INPUT",
                "Invalid parameter type: nested objects and arrays are not allowed.",
                { correlationId: req.correlationId },
              ),
            );
        }
      }
    }
  }
  next();
};

app.use(rejectNestedObjects);

// Enable HTTP response compression for responses exceeding 1KB (1024 bytes)
app.use(compression({ threshold: 1024 }));

scheduleCleanupJob(prisma);
scheduleSoftDeletePurgeJob(prisma);
const poolMonitor = schedulePoolMonitoring(prisma);

const RESERVED_USERNAMES = [
  "admin",
  "root",
  "stellar",
  "system",
  "superuser",
  "administrator",
  "support",
];

// ---------------------------------------------------------------------------
// #51 — ETag Caching Middleware for Federation Endpoint
// ---------------------------------------------------------------------------
const etagCache = (req, res, next) => {
  const originalJson = res.json.bind(res);

  res.json = (body) => {
    const bodyString = JSON.stringify(body);
    const hash = crypto.createHash("sha256").update(bodyString).digest("hex");
    const etag = `"${hash}"`;

    res.set("ETag", etag);

    const clientEtag = req.get("If-None-Match");
    if (clientEtag && clientEtag === etag) {
      return res.status(304).end();
    }

    return originalJson(body);
  };

  next();
};

const getLocalUserByAddress = async (address) =>
  poolGet(
    "SELECT username, address FROM username_registry WHERE address = $1 AND deleted_at IS NULL LIMIT 1",
    [address],
  );

const getLocalUserByUsername = async (username) =>
  poolGet(
    "SELECT username, address FROM username_registry WHERE username = $1 LIMIT 1",
    [username],
  );

const listLocalUsers = async (search, page, limit, cursorPoint = null) => {
  const searchPattern = `%${search}%`;
  const LIKE_FILTER =
    "WHERE (username LIKE ? COLLATE NOCASE OR address LIKE ? COLLATE NOCASE)";

  if (cursorPoint) {
    // Keyset mode for the fallback path as well. created_at is stored as an
    // ISO-8601 string, so lexicographic comparison matches chronological
    // ordering and the tuple predicate seeks straight past the cursor row.
    const rows = await poolAll(
      `SELECT username, address, created_at
      FROM username_registry
      ${LIKE_FILTER}
      AND (created_at < ? OR (created_at = ? AND username < ?))
      ORDER BY created_at DESC, username DESC
      LIMIT ?`,
      [
        searchPattern,
        searchPattern,
        String(cursorPoint.createdAt),
        String(cursorPoint.createdAt),
        String(cursorPoint.username),
        limit + 1,
      ],
    );
    const normalized = rows.map((row) => ({
      username: row.username,
      address: row.address,
      createdAt: row.created_at,
    }));
    const {
      rows: pageRows,
      hasMore,
      nextCursor,
    } = paginateByKeyset(normalized, limit);
    return cursorPaginatedResponse(
      pageRows.map((user) => ({
        username: user.username,
        address: user.address,
        created_at: user.createdAt,
      })),
      { limit, nextCursor, hasMore },
    );
  }

  const skip = (page - 1) * limit;
  const rows = await poolAll(
    `SELECT username, address, created_at
     FROM username_registry
     WHERE username ILIKE $1 OR address ILIKE $1
     ORDER BY created_at DESC
     LIMIT $2 OFFSET $3`,
    [searchPattern, limit, skip],
  );

  const countRow = await poolGet(
    `SELECT COUNT(*) AS "totalCount"
     FROM username_registry
     WHERE username ILIKE $1 OR address ILIKE $1`,
    [searchPattern],
  );

  const totalCount = Number(countRow?.totalCount || 0);
  return paginatedResponse(
    rows.map((user) => ({
      username: user.username,
      address: user.address,
      created_at: user.created_at,
    })),
    totalCount,
    { page, limit },
  );
};

const registerLocalUser = async ({ username, address, isPrimary = false }) => {
  // Rely on the UNIQUE constraint on username_registry.username rather than a
  // pre-check SELECT so concurrent requests cannot both pass the existence check
  // and then race to insert, producing a duplicate or an unhandled error.
  try {
    await poolRun(
      `INSERT INTO username_registry (username, address, created_at)
       VALUES ($1, $2, $3)`,
      [username, address, new Date().toISOString()],
    );
  } catch (err) {
    // 23505 = PostgreSQL unique_violation; SQLITE_CONSTRAINT covers SQLite.
    if (err.code === '23505' || err.code === 'SQLITE_CONSTRAINT' ||
        (err.message && err.message.includes('UNIQUE'))) {
      const conflictError = new Error(
        'Username is already taken. Please choose another.',
      );
      conflictError.statusCode = 409;
      throw conflictError;
    }
    throw err;
  }
};

// Expose /metrics endpoint for Prometheus to scrape

/**
 * @openapi
 * /metrics:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /metrics
 *     responses:
 *       200:
 *         description: Success
 *       401:
 *         description: Unauthorized — missing or invalid METRICS_TOKEN
 */
app.get("/metrics", async (req, res, next) => {
  // Require a bearer token or query-string token when METRICS_TOKEN is set.
  // This protects operational metrics (memory, CPU, connection counts, etc.)
  // from unauthenticated access while allowing scraper tools (Prometheus,
  // Grafana Agent) to authenticate via a simple shared secret.
  //
  //   Authorization: Bearer <token>      (preferred)
  //   ?token=<token>                      (fallback for scrapers that cannot
  //                                        set headers, e.g. blackbox-exporter)
  const metricsToken = process.env.METRICS_TOKEN;
  if (metricsToken) {
    const authHeader = req.headers["authorization"] || "";
    const bearerToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7)
      : null;
    const queryToken = req.query.token || null;
    const provided = bearerToken || queryToken;

    if (!provided || provided !== metricsToken) {
      return next(new ApiError("UNAUTHENTICATED", "Unauthorized: missing or invalid metrics token"));
    }
  }

  try {
    res.set("Content-Type", getContentType());
    const metrics = await getMetrics();
    res.end(metrics);
  } catch (err) {
    return next(new ApiError("INTERNAL_ERROR", "Failed to generate metrics", { cause: err }));
  }
});

/**
 * @openapi
 * /federation:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /federation
 *     responses:
 *       200:
 *         description: Success
 */
app.get(
  "/federation",
  ipLimiter,
  etagCache,
  validateSchema({ query: federationQuerySchema }),
  async (req, res, next) => {
    const { q: queryValue, type } = req.query;

    try {
      if (type === "id") {
        const cacheKey = federationIdKey(queryValue);
        const cached = await federationLookupCached(cacheKey, async () => {
          // #613 — an address can have several usernames; a reverse lookup
          // resolves to the primary one.
          const row = await prisma.user.findFirst({
            where: {
              address: { equals: queryValue, mode: "insensitive" },
              deletedAt: null,
            },
            select: {
              username: true,
              address: true,
              memoType: true,
              memo: true,
              flaggedAt: true,
            },
            orderBy: PRIMARY_USERNAME_ORDER,
          });

          if (!row) return null;
          if (row.flaggedAt) {
            const forbiddenError = new Error("Address is blocked");
            forbiddenError.statusCode = 403;
            throw forbiddenError;
          }

          const response = {
            stellar_address: `${row.username}*${process.env.DOMAIN || "localhost"}`,
            account_id: row.address,
          };
          if (row.memoType) {
            response.memo_type = row.memoType;
            response.memo = row.memo;
          }
          return response;
        });

        if (!cached) {
          const notFoundError = new Error("Address not found");
          notFoundError.statusCode = 404;
          return next(notFoundError);
        }

        return res.json(cached);
      } else if (type === "name" || !type) {
        const nameTag = normalizeNameTag(queryValue);
        const queryName = nameTag.toLowerCase();
        const cacheKey = federationNameKey(queryName);

        const cached = await federationLookupCached(cacheKey, async () => {
          let row;
          try {
            row = await prisma.user.findFirst({
              where: { username: queryName, deletedAt: null },
              select: {
                address: true,
                memoType: true,
                memo: true,
                flaggedAt: true,
              },
            });

            if (row && row.flaggedAt) {
              const forbiddenError = new Error("Address is blocked");
              forbiddenError.statusCode = 403;
              throw forbiddenError;
            }
          } catch (error) {
            if (error.statusCode === 403) throw error;
            if (!shouldFallbackToLocalRegistry(error)) {
              throw error;
            }

            const localRow = await getLocalUserByUsername(queryName);
            row = localRow
              ? { address: localRow.address, memoType: null, memo: null }
              : null;
          }

          const address = row?.address || USER_DATABASE[queryName];
          if (!address) return null;

          const response = {
            stellar_address: address,
            account_id: address,
          };
          if (row?.memoType) {
            response.memo_type = row.memoType;
            response.memo = row.memo;
          }
          return response;
        });

        if (!cached) {
          const notFoundError = new Error("Name tag not found");
          notFoundError.statusCode = 404;
          return next(notFoundError);
        }

        return res.json(cached);
      } else {
        return next(
          new ApiError(
            "INVALID_INPUT",
            "Unsupported query type. Supported types: 'id', 'name'",
          ),
        );
      }
    } catch (error) {
      const dbError = new Error("Database lookup failed", { cause: error });
      dbError.statusCode = 500;
      return next(dbError);
    }
  },
);

// Initialise profanity filter once at module load (reused across requests).
const profanityFilter = new Filter();
const verifyFreighterRegistrationSignature = ({
  username,
  address,
  signature,
  signerAddress,
}) => {
  const message = `register:${username}:${address}`;
  const claimedSigner = signerAddress || address;

  if (!StrKey.isValidEd25519PublicKey(claimedSigner)) {
    const error = new Error("Invalid signer address format.");
    error.statusCode = 400;
    throw error;
  }

  const keypair = Keypair.fromPublicKey(claimedSigner);

  let signatureBuffer;
  if (Buffer.isBuffer(signature)) {
    signatureBuffer = signature;
  } else if (typeof signature === "string") {
    // If it's a 128-char hex string
    if (signature.length === 128 && /^[0-9a-fA-F]+$/.test(signature)) {
      signatureBuffer = Buffer.from(signature, "hex");
    } else {
      signatureBuffer = Buffer.from(signature, "base64");
      // If the resulting buffer is 86-88 bytes long, it might be the ASCII bytes of a base64 string (double encoded)
      if (signatureBuffer.length >= 80 && signatureBuffer.length <= 90) {
        const text = signatureBuffer.toString("utf8");
        if (/^[a-zA-Z0-9+/]+={0,2}$/.test(text)) {
          signatureBuffer = Buffer.from(text, "base64");
        }
      }
    }
  } else {
    throw new Error("Invalid message signature format.");
  }

  // --- SEP-0053 Verification Logic ---
  // Freighter adds a specific prefix and hashes the payload before signing
  const prefix = Buffer.from("Stellar Signed Message:\n", "utf8");
  const messageBytes = Buffer.from(message, "utf8");
  const payload = Buffer.concat([prefix, messageBytes]);
  const messageHash = crypto.createHash("sha256").update(payload).digest();

  // Verify against the hashed payload (SEP-0053) first
  if (!keypair.verify(messageHash, signatureBuffer)) {
    // If that fails, try verifying the raw message directly in case the wallet used signBlob
    if (!keypair.verify(messageBytes, signatureBuffer)) {
      // Also try verifying the payload without hashing it
      if (!keypair.verify(payload, signatureBuffer)) {
        const error = new Error("Signature verification failed.");
        error.statusCode = 401;
        throw error;
      }
    }
  }

  if (claimedSigner !== address) {
    const error = new Error(
      "Signer address does not match the connected wallet.",
    );
    error.statusCode = 401;
    throw error;
  }

  return claimedSigner;
};

/**
 * Registration endpoint with multi-signer threshold verification
 *
 * For single-signer accounts:
 * - Signature must be the account's public key or a registered signer
 * - Basic validation of address format
 *
 * For multi-signer accounts (enterprise):
 * - Fetches account signers and thresholds from Horizon
 * - Validates that provided signature(s) meet minimum threshold
 * - Ensures authorization requirements are satisfied
 */

/**
 * @openapi
 * /register:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /register
 *     responses:
 *       200:
 *         description: Success
 */
app.post(
  "/register",
  ipLimiter,
  idempotencyMiddleware(redisClient),
  requireJson,
  validateSchema({ body: registerBodySchema }),
  async (req, res, next) => {
    // registerBodySchema has already guaranteed that username is a trimmed
    // 3-20 character alphanumeric string and address is a non-empty trimmed
    // string, so those shape checks are not repeated here.
    const safeUsername = xss(req.body.username);
    const username = normalizeNameTag(safeUsername);
    const {
      address,
      memo_type: memoType,
      memo,
      signature = "",
      signerAddress = "",
    } = req.body;

    if (address.toUpperCase().startsWith("S")) {
      return next(
        new ApiError(
          "INVALID_INPUT",
          "Never share your Secret Key. Please register using your Public Key (starts with G).",
        ),
      );
    }

    // Extract the username part before the * for the profanity check
    const usernameLocalPart = username.includes("*")
      ? username.split("*")[0]
      : username;

    // Reject usernames containing profanity or offensive words.
    if (profanityFilter.isProfane(usernameLocalPart)) {
      return next(
        new ApiError("INVALID_INPUT", "Username contains restricted words"),
      );
    }

    if (!StrKey.isValidEd25519PublicKey(address)) {
      const error = new Error("Invalid Stellar Public Key format.");
      error.statusCode = 400;
      return next(error);
    }

    const memoError = validateMemo(memoType, memo);
    if (memoError) {
      return next(new ApiError("INVALID_INPUT", memoError));
    }

    const normalizedUsername = username.toLowerCase();

    const normalizedLocalPart = normalizedUsername.includes("*")
      ? normalizedUsername.split("*")[0]
      : normalizedUsername;
    if (RESERVED_USERNAMES.includes(normalizedLocalPart)) {
      return next(new ApiError("FORBIDDEN", "Username is reserved."));
    }

    const RESERVED_NAMES = [
      "admin",
      "root",
      "support",
      "system",
      "stellar",
      "api",
      "help",
    ];
    if (RESERVED_NAMES.includes(normalizedUsername)) {
      return next(
        new ApiError(
          "FORBIDDEN",
          "This username is reserved and cannot be registered.",
        ),
      );
    }

    try {
      // #613 — an address may carry several usernames (aliases). Registration
      // adds another while the address is under the cap; the first username
      // registered for an address becomes its primary. Reverse (type=id)
      // federation lookups resolve to that primary.
      let usernameCount = 0;
      try {
        usernameCount = await prisma.user.count({
          where: { address, deletedAt: null },
        });
      } catch (error) {
        if (!shouldFallbackToLocalRegistry(error)) {
          throw error;
        }

        // Degraded path: the exact alias count is unavailable, so fall back to
        // a presence check. The 5-username cap is enforced best-effort here.
        usernameCount = (await getLocalUserByAddress(address)) ? 1 : 0;
      }

      if (usernameCount >= MAX_USERNAMES_PER_ADDRESS) {
        return next(
          new ApiError(
            "CONFLICT",
            `This address already has the maximum of ${MAX_USERNAMES_PER_ADDRESS} federation usernames.`,
          ),
        );
      }
      const isPrimary = usernameCount === 0;

      let verificationResult = null;
      if (signature) {
        const isLegacyPublicKeyFlow =
          StrKey.isValidEd25519PublicKey(signature) && !signerAddress;

        if (isLegacyPublicKeyFlow) {
          verificationResult = await verifyMultiSignerThreshold(
            address,
            [signature],
            {
              operationType: "management",
            },
          );

          if (!verificationResult.success) {
            const verificationError = new Error(
              verificationResult.errorMessage ||
                "Signature verification failed",
            );
            verificationError.statusCode = 401;
            throw verificationError;
          }
        } else {
          const claimedSigner = verifyFreighterRegistrationSignature({
            username: req.body.username,
            address: req.body.address, // Make sure this is using the raw body too!
            signature,
            signerAddress,
          });

          verificationResult = {
            success: true,
            accountId: claimedSigner,
            operationType: "message",
            requiredThreshold: 1,
            totalWeight: 1,
            signatureCount: 1,
            uniqueSignerCount: 1,
            signatures: [
              {
                publicKey: claimedSigner,
                weight: 1,
                isValid: true,
              },
            ],
            thresholds: {
              low_threshold: 1,
              med_threshold: 1,
              high_threshold: 1,
            },
            signerCount: 1,
            errorMessage: null,
          };
        }
      }

      try {
        await prisma.user.create({
          data: {
            username: normalizedUsername,
            address,
            isPrimary,
            ...(memoType && { memoType, memo }),
          },
        });
        // Invalidate any stale federation cache entries for this username/address
        invalidateFederationCache(normalizedUsername, address);
      } catch (error) {
        if (!shouldFallbackToLocalRegistry(error)) {
          throw error;
        }

        await registerLocalUser({
          username: normalizedUsername,
          address,
          isPrimary,
        });
      }

      await recordActivity(prisma, {
        username: normalizedUsername,
        action: ACTIVITY_ACTIONS.USER_REGISTERED,
        metadata: {
          address,
          is_primary: isPrimary,
          ...(memoType && { memo_type: memoType }),
        },
        req,
      });

      return res.status(201).json({
        ok: true,
        username: normalizedUsername,
        address,
        is_primary: isPrimary,
        federation_address: `${normalizedUsername}*${process.env.DOMAIN || "localhost"}`,
        ...(verificationResult && {
          verification: {
            accountId: verificationResult.accountId,
            signerCount: verificationResult.signerCount,
            thresholdMet: verificationResult.success,
            requiredThreshold: verificationResult.requiredThreshold,
            providedWeight: verificationResult.totalWeight,
          },
        }),
        ...(memoType && { memo_type: memoType, memo }),
      });
    } catch (error) {
      if (
        error.code === "23505" ||
        error.code === "P2002" ||
        (error.message && error.message.includes("UNIQUE"))
      ) {
        return next(
          new ApiError(
            "CONFLICT",
            "Username is already taken. Please choose another.",
          ),
        );
      }

      // Handle verification errors
      if (error.message && error.message.includes("Account not found")) {
        const notFoundError = new Error(
          `Account not found on Horizon: ${address}`,
        );
        notFoundError.statusCode = 404;
        return next(notFoundError);
      }

      // Handle signature verification errors
      if (error.statusCode === 401) {
        return next(error);
      }

      // Handle other errors
      logger.error({ err: error.message }, "Registration error:");
      const registrationError = new Error(
        `Registration verification failed: ${error.message}`,
      );
      registrationError.statusCode = 500;
      return next(registrationError);
    }
  },
);

app.all("/register", (req, res, next) =>
  next(new ApiError("METHOD_NOT_ALLOWED")),
);

/**
 * @openapi
 * /lookup:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /lookup
 *     responses:
 *       200:
 *         description: Success
 */
app.get(
  "/lookup",
  validateSchema({ query: lookupQuerySchema }),
  async (req, res, next) => {
    const { address = "", search = "" } = req.query;

    if (address) {
      try {
        const result = await lookupCached(address, async () => {
          let row;
          try {
            // #613 — an address can have several usernames; return the primary.
            row = await prisma.user.findFirst({
              where: { address, deletedAt: null },
              select: { username: true },
              orderBy: PRIMARY_USERNAME_ORDER,
            });
          } catch (error) {
            if (!shouldFallbackToLocalRegistry(error)) {
              throw error;
            }
            row = await getLocalUserByAddress(address);
          }
          return row ? { username: row.username, address } : null;
        });

        if (!result) {
          const notFoundError = new Error(
            "Username not found for this address",
          );
          notFoundError.statusCode = 404;
          return next(notFoundError);
        }

        return res.json(result);
      } catch (err) {
        logger.error(err, "🚨 ACTUAL PRISMA ERROR:");

        const dbError = new Error("Database lookup failed", { cause: err });
        dbError.statusCode = 500;
        return next(dbError);
      }
    }

    const {
      limit: cursorLimit,
      cursor,
      invalid: invalidCursor,
    } = parseCursorQuery(req.query);
    const { page, limit, skip } = parsePagination(req.query);
    if (invalidCursor) {
      return next(new ApiError("INVALID_INPUT", "Invalid cursor parameter"));
    }

    const where = {
      deletedAt: null,
      OR: [
        { username: { contains: search, mode: "insensitive" } },
        { address: { contains: search, mode: "insensitive" } },
      ],
    };

    try {
      let response = null;
      try {
        if (cursor) {
          // Keyset mode: seek straight past the cursor row instead of skipping
          // every preceding row, so deep pages cost the same as page one.
          const candidates = await prisma.user.findMany({
            where: { AND: [where, keysetWhereDesc(cursor)] },
            orderBy: [{ createdAt: "desc" }, { username: "desc" }],
            take: cursorLimit + 1,
          });
          const { rows, hasMore, nextCursor } = paginateByKeyset(
            candidates,
            cursorLimit,
          );
          response = cursorPaginatedResponse(
            rows.map((user) => ({
              username: user.username,
              address: user.address,
              created_at: user.createdAt.toISOString(),
            })),
            { limit: cursorLimit, nextCursor, hasMore },
          );
        } else {
          const [totalCount, rows] = await prisma.$transaction([
            prisma.user.count({ where }),
            prisma.user.findMany({
              where,
              orderBy: [{ createdAt: "desc" }, { username: "desc" }],
              skip,
              take: limit,
            }),
          ]);

          response = paginatedResponse(
            rows.map((user) => ({
              username: user.username,
              address: user.address,
              created_at: user.createdAt.toISOString(),
            })),
            totalCount,
            { page, limit },
          );
        }
      } catch (error) {
        if (!shouldFallbackToLocalRegistry(error)) {
          throw error;
        }

        response = await listLocalUsers(search, page, limit, cursor);
      }

      return res.json(response);
    } catch (error) {
      const dbError = new Error("Database lookup failed", { cause: error });
      dbError.statusCode = 500;
      return next(dbError);
    }
  },
);

/**
 * @openapi
 * /users:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /users
 *     responses:
 *       200:
 *         description: Success
 */
app.get(
  "/users",
  validateSchema({ query: usersQuerySchema }),
  async (req, res, next) => {
    const {
      limit: cursorLimit,
      cursor,
      invalid: invalidCursor,
    } = parseCursorQuery(req.query);
    const { page, limit, skip } = parsePagination(req.query);
    if (invalidCursor) {
      return next(new ApiError("INVALID_INPUT", "Invalid cursor parameter"));
    }
    const search = req.query.search ?? null;

    const where = search
      ? {
          deletedAt: null,
          OR: [
            { username: { contains: search, mode: "insensitive" } },
            { address: { contains: search, mode: "insensitive" } },
          ],
        }
      : { deletedAt: null };

    try {
      if (cursor) {
        // Keyset mode: seek straight past the cursor row instead of skipping
        // every preceding row, so deep pages cost the same as page one.
        const candidates = await prisma.user.findMany({
          where: { AND: [where, keysetWhereDesc(cursor)] },
          orderBy: [{ createdAt: "desc" }, { username: "desc" }],
          take: cursorLimit + 1,
        });
        const { rows, hasMore, nextCursor } = paginateByKeyset(
          candidates,
          cursorLimit,
        );
        const data = rows.map((user) => ({
          username: user.username,
          address: user.address,
          created_at: user.createdAt ? user.createdAt.toISOString() : undefined,
        }));
        return res.json(
          cursorPaginatedResponse(data, {
            limit: cursorLimit,
            nextCursor,
            hasMore,
          }),
        );
      }

      const [totalCount, rows] = await prisma.$transaction([
        prisma.user.count({ where }),
        prisma.user.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { username: "desc" }],
          skip,
          take: limit,
        }),
      ]);

      const totalPages = Math.ceil(totalCount / limit);
      const data = rows.map((user) => ({
        username: user.username,
        address: user.address,
        created_at: user.createdAt ? user.createdAt.toISOString() : undefined,
      }));

      res.json({
        data,
        meta: {
          total: totalCount,
          totalCount,
          page,
          currentPage: page,
          limit,
          totalPages,
        },
        totalCount,
        totalPages,
        currentPage: page,
      });
    } catch (error) {
      const dbError = new Error("Database error", { cause: error });
      dbError.statusCode = 500;
      return next(dbError);
    }
  },
);
// Request versioning: URI (/api/v1, /api/v2) first, then Accept-Version /
// API-Version header, defaulting to v1. Routers below then decide routing.
app.use(apiVersion);

// RFC 8594 deprecation headers: attaches Deprecation/Sunset/Link to endpoints
// listed in src/config/deprecations.js and logs a server-side warning.
app.use(deprecationMiddleware());

// v2 first so an explicit /api/v2 request wins over the unversioned fallback.
app.use("/api/v2", v2Router);
// Explicit v1 mount, then /api (no version) and the legacy unversioned root
// both resolve to v1 so existing clients keep working unchanged.
app.use("/api/v1", v1Router);
// #492 — Strict rate limiter for auth/login endpoints. These are prime
// brute-force targets, so they get a much tighter budget than the global
// limiter. Uses the same Redis-backed store so the limit is shared across
// all distributed nodes.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  store: redisClient
    ? new RedisStore({
        sendCommand: (...args) => redisClient.sendCommand(args),
      })
    : undefined,
  standardHeaders: true,
  legacyHeaders: true,
  message: errorBody(
    "RATE_LIMITED",
    "Too many requests, please try again later.",
  ),
  keyGenerator: (req) => getClientIp(req, trustedProxyConfig),
});

app.use("/api", v1Router);
app.use("/", v1Router);
// Auth endpoints (email OTP verification) - uses Redis when available
app.use(
  "/auth",
  authLimiter,
  require("./src/routes/v1/authRoutes")(redisClient),
);

// API key management endpoints (rotation, invalidation, listing)
app.use("/auth/api-keys", require("./src/routes/v1/apiKeyRoutes")(redisClient));

// #497 — Expose RSA public key as a JWKS document so external services can
// verify RS256-signed tokens without sharing a secret.

/**
 * @openapi
 * /.well-known/jwks.json:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /.well-known/jwks.json
 *     responses:
 *       200:
 *         description: Success
 */
app.get("/.well-known/jwks.json", (_req, res, next) => {
  try {
    const { getJwks } = require("./src/utils/jwt");
    const jwks = getJwks();
    res.setHeader("Content-Type", "application/json");
    // Cache for 1 hour — key rotations are infrequent and consumers should
    // re-fetch on verification failure anyway.
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.json(jwks);
  } catch (err) {
    logger.warn({ err }, "JWKS endpoint: JWT_PUBLIC_KEY is not configured");
    return next(
      new ApiError(
        "SERVICE_UNAVAILABLE",
        "JWKS not available: public key not configured.",
        { cause: err, retryable: false },
      ),
    );
  }
});

/**
 * @openapi
 * /.well-known/stellar.toml:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /.well-known/stellar.toml
 *     responses:
 *       200:
 *         description: Success
 */
app.get("/.well-known/stellar.toml", (_req, res) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", "text/plain");
  res.send(
    `FEDERATION_SERVER="${process.env.FEDERATION_SERVER_URL || `https://${process.env.STELLAR_TAG_DOMAIN}/federation`}"\n`,
  );
});

/**
 * @openapi
 * /api/v1/time:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /api/v1/time
 *     responses:
 *       200:
 *         description: Success
 */
app.get("/api/v1/time", (_req, res) => {
  res.status(200).json({ time: new Date().toISOString() });
});

app.use(require("./src/routes/v1/healthRoutes")(redisClient));

// #295 — Report 5xx errors to Sentry (via defaultShouldHandleError) before
// they reach our own JSON error handler below.
if (process.env.SENTRY_DSN) {
  Sentry.setupExpressErrorHandler(app);
}

// Unmatched routes and every error share the standard envelope.
app.use(notFoundHandler);
app.use(buildErrorHandler(isPrismaConnectionError));

const SHUTDOWN_TIMEOUT_MS =
  parseInt(process.env.SHUTDOWN_TIMEOUT_MS, 10) || 10_000;

// #380 — Single idempotent shutdown coordinator. Repeated SIGTERM/SIGINT
// signals (or a signal racing a forced exit) are no-ops because the whole
// routine is guarded by one memoised promise.
let shutdownPromise = null;

const gracefulShutdown = (
  server,
  prismaClient,
  signal,
  redis = null,
  { timeoutMs = SHUTDOWN_TIMEOUT_MS } = {},
) => {
  if (shutdownPromise) {
    logger.info(`Received ${signal} while already shutting down; ignoring.`);
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    logger.info(`\nReceived ${signal}. Shutting down gracefully...`);

    // 1. Flip readiness so health checks report draining and load balancers
    //    stop routing new traffic to this instance.
    setShuttingDown(true);

    // 2. Stop accepting new HTTP connections and let in-flight requests drain.
    const closeServer = new Promise((resolve) => {
      if (!server || typeof server.close !== "function") return resolve();
      server.close(() => resolve());
      // Also drop idle keep-alive sockets so close() can complete promptly.
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
    });

    // 3. Abort new background scheduling and stop the pool monitor so it
    //    doesn't produce misleading warnings during the shutdown window.
    try {
      poolMonitor.stop();
    } catch (err) {
      logger.error(err, "Error stopping pool monitor during shutdown:");
    }

    // 4. Await bounded in-flight work under a single deadline.
    let deadlineTimer;
    const deadline = new Promise((resolve) => {
      deadlineTimer = setTimeout(() => {
        logger.error(
          `Graceful shutdown timed out after ${timeoutMs / 1000}s, forcing exit.`,
        );
        resolve("timeout");
      }, timeoutMs);
      if (typeof deadlineTimer.unref === "function") deadlineTimer.unref();
    });

    const outcome = await Promise.race([
      closeServer.then(() => "drained"),
      deadline,
    ]);

    // 5. Close resources in order: webhook worker/queue, Redis, then Prisma.
    try {
      const { closeWebhookWorker } = require("./src/webhooks/worker");
      if (typeof closeWebhookWorker === "function") {
        await closeWebhookWorker();
      }
    } catch (err) {
      logger.error(err, "Error closing webhook worker during shutdown:");
    }

    if (redis) {
      try {
        await redis.quit();
      } catch (err) {
        logger.error(err, "Error disconnecting Redis during shutdown:");
      }
    }

    try {
      await prismaClient.$disconnect();
    } catch (err) {
      logger.error(err, "Error disconnecting Prisma during shutdown:");
    }

    clearTimeout(deadlineTimer);
    return outcome;
  })();

  return shutdownPromise;
};

if (require.main === module) {
  const {
    checkMigrations,
    enforceMigrationPolicy,
  } = require("./src/migrate-check");

  const startServer = () => {
    const server = app.listen(PORT, "0.0.0.0", () => {
      logger.info(`Server successfully initialized on port ${PORT}`);
    });

    server.on("error", (e) => {
      if (e.code === "EADDRINUSE") {
        logger.error(
          e,
          `Port ${PORT} is in use, forcing shutdown so Railway can restart cleanly.`,
        );
        process.exit(1);
      }
    });

    const onSignal = (sig) => {
      gracefulShutdown(server, prisma, sig, redisClient)
        .then((outcome) => {
          process.exit(outcome === "timeout" ? 1 : 0);
        })
        .catch((err) => {
          logger.error(err, "Unexpected error during graceful shutdown:");
          process.exit(1);
        });
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  };

  // Verify the database is not out of sync with the Prisma migrations before
  // binding a port, so schema drift surfaces as a clear startup error instead
  // of a cryptic failure on the first query. In strict mode this exits
  // (non-zero) when migrations are pending; in permissive mode it warns and
  // continues. The server only boots once the result is known.
  checkMigrations()
    .then((result) => {
      const { shouldExit } = enforceMigrationPolicy(result);
      if (shouldExit) {
        logger.error(
          "[migrate-check] Aborting startup: database migrations are not applied.",
        );
        process.exit(1);
      }
      startServer();
    })
    .catch((err) => {
      // Unexpected failure running the check itself — refuse to start deceptively
      // healthy when we couldn't validate schema parity.
      logger.error(
        err,
        "[migrate-check] Failed to verify migration status at startup.",
      );
      process.exit(1);
    });
}

module.exports = {
  app,
  gracefulShutdown,
  rejectNestedObjects,
  validateMemo,
  isShuttingDown: () => shutdownPromise !== null,
  trustedProxyConfig,
  getClientIp: (req) => getClientIp(req, trustedProxyConfig),
};
