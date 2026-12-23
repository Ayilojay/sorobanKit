# Environment Variable Reference

This document is the canonical reference for every environment variable used across the workspaces in this repository. It covers the backend API (`stellar-payment-platform`), the payment dashboard (`payment-dashboard`), shared root variables, and CI-only variables.

If you add, rename, or remove an environment variable in source code or in `.env.example`, update this file in the same pull request.

## Table of Contents

- [How to use this document](#how-to-use-this-document)
- [Backend / API (`stellar-payment-platform`)](#backend--api-stellar-payment-platform)
  - [Server](#server)
  - [Authentication](#authentication)
  - [Database](#database)
  - [Redis](#redis)
  - [Stellar network](#stellar-network)
  - [Rate limiting](#rate-limiting)
  - [CORS](#cors)
  - [Feature flags (Redis-dependent)](#feature-flags-redis-dependent)
  - [Webhook worker](#webhook-worker)
  - [Export worker](#export-worker)
  - [Admin](#admin)
  - [Observability](#observability)
  - [Log retention (per-service)](#log-retention-per-service)
  - [Circuit breaker](#circuit-breaker)
  - [Bulkhead](#bulkhead)
  - [Migration](#migration)
  - [Deployment / rollout](#deployment--rollout)
- [Dashboard (`payment-dashboard`)](#dashboard-payment-dashboard)
- [Shared / root (bootstrap and drift detection)](#shared--root-bootstrap-and-drift-detection)
- [CI / workflow-only](#ci--workflow-only)
- [Credential rotation exercise](#credential-rotation-exercise)
- [Secrets and redaction](#secrets-and-redaction)
- [Environment-specific behavior](#environment-specific-behavior)
- [Drift detection](#drift-detection)
- [Backward compatibility](#backward-compatibility)

---

## How to use this document

- **Required** means the application or bootstrap will refuse to start if the variable is absent or empty.
- **Optional** means a default applies when the variable is unset.
- **Secret** variables are marked with 🔒. Never log their values, include them in error messages, or commit them to source control.
- **Build-time** (dashboard only) variables are baked into the JavaScript bundle at `vite build` time. Changing them without rebuilding has no effect.
- Validation rules come from `config/envCheck.js` unless noted otherwise.

---

## Backend / API (`stellar-payment-platform`)

### Server

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | Optional | `3000` | TCP port the API server listens on. Must be a positive integer. |
| `NODE_ENV` | Optional | `development` | Runtime environment. Accepted values: `development`, `staging`, `production`, `test`. When `NODE_ENV=production`, `STELLAR_NETWORK` must be `mainnet` and `REDIS_URL` must be set; otherwise `checkDeploymentEnv` returns errors. The local bootstrap refuses to start when this is `production`. |
| `LOG_LEVEL` | Optional | `debug` in dev, `info` in prod | Logger verbosity. Defaults to `debug` when `NODE_ENV` is not `production`, `info` otherwise. Typical values: `error`, `warn`, `info`, `debug`. |
| `CORS_ALLOWED_ORIGINS` | Optional | _(none)_ | Comma-separated list of origins the API accepts cross-origin requests from (e.g. `https://app.example.com,https://staging.example.com`). When unset, the CORS policy falls back to its compiled-in defaults. |
| `ORIGIN_CACHE_TTL_MS` | Optional | `300000` | Time-to-live in milliseconds for the approved CORS origins cache. Default is 5 minutes. Must be a positive integer. |
| `TRUSTED_PROXIES` | Optional | _(empty)_ | Comma-separated list of reverse-proxy IP addresses or CIDR ranges trusted to set `X-Forwarded-For` / `X-Real-IP`. **Empty is the safe default**: the socket peer address is always used as the client IP and forwarding headers are ignored. Invalid IP or CIDR entries cause a startup failure. Example: `10.0.0.0/8,192.168.1.10,::1`. |
| `TRUST_PROXY` | Optional | _(none)_ | Lower-level Express trust-proxy setting. Prefer `TRUSTED_PROXIES` for explicit IP/CIDR configuration. |
| `REQUEST_DEADLINE_MS` | Optional | _(varies)_ | Maximum time in milliseconds the API allows for a single request before timing it out. |
| `CLEANUP_SHUTDOWN_TIMEOUT_MS` | Optional | _(varies)_ | Time in milliseconds to wait for in-flight requests to drain during graceful shutdown. |
| `API_REPLICAS` | Optional | _(varies)_ | Number of API server replicas in the deployment. Used for capacity planning and canary traffic split calculations. |
| `APP_VERSION` | Optional | _(varies)_ | Application version string. Appears in health-check responses and deploy audit records. |
| `SERVICE_DOMAIN` | Optional | _(varies)_ | External hostname for this service deployment (e.g. `api.example.com`). Used in link generation and error responses. |
| `DOMAIN` | Optional | _(varies)_ | Primary domain for the deployment. Used in federation lookups and service identity. |

### Authentication

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `JWT_SECRET` | **Required** | _(none)_ | 🔒 Symmetric secret used to sign and verify JSON Web Tokens. **Must be at least 32 characters** (enforced by `checkDeploymentEnv`). Placeholder values matching `changeme`, `change-me`, `secret`, `password`, `default`, `example`, `test`, or `xxx` are rejected at startup. Never log this value. |
| `JWT_ISSUER` | Optional | `stellar-tags` | Expected `iss` claim in incoming JWTs. Tokens with a different issuer are rejected. |
| `JWT_EXPIRY` | Optional | _(varies)_ | Lifetime of issued JWTs (e.g. `1h`, `7d`). |
| `JWT_PRIVATE_KEY` | Optional | _(none)_ | 🔒 PEM-encoded private key for asymmetric JWT signing (RS256/ES256). Used instead of `JWT_SECRET` when asymmetric signing is configured. |
| `JWT_PUBLIC_KEY` | Optional | _(none)_ | 🔒 PEM-encoded public key for asymmetric JWT verification. Required when `JWT_PRIVATE_KEY` is set. |
| `CHALLENGE_TTL_MS` | Optional | _(varies)_ | Time-to-live in milliseconds for authentication challenges before they expire. |
| `ADMIN_TOKEN` | Optional | _(none)_ | 🔒 Bearer token granting access to admin-only API endpoints. |
| `ADMIN_API_KEY` | Optional | _(none)_ | 🔒 API key for admin operations. |
| `ADMIN_STEP_UP_TTL_MS` | Optional | _(varies)_ | Duration in milliseconds a step-up authentication grant stays valid for admin actions. |

### Database

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DATABASE_URL` | **Required** | `postgresql://stellar:stellar@127.0.0.1:5432/stellar_tags_dev` | 🔒 PostgreSQL connection string. Must start with `postgres://` or `postgresql://` (enforced by `checkDeploymentEnv`). **The default is a local-only bootstrap value and must not reach production.** The bootstrap refuses to run when this URL matches production-looking hosts (`.rds.amazonaws.com`, `.neon.tech`, `.supabase.co`, `.azure.com`, `.render.com`, `.herokuapp.com`, or anything matching `/prod/i`). |
| `DIRECT_DATABASE_URL` | Optional | `postgresql://stellar:stellar@127.0.0.1:5432/stellar_tags_dev` | 🔒 Non-pooled PostgreSQL connection string used for Prisma migrations. **Local-only default; must not reach production.** Required when using a PgBouncer-style connection pooler in front of the main `DATABASE_URL`. |
| `DB_POOL_SIZE` | Optional | `10` | Maximum number of connections in the Prisma connection pool. Must be a positive integer. |
| `DB_POOL_TIMEOUT` | Optional | `30` | Timeout in seconds for acquiring a connection from the pool. Must be a positive integer. |
| `DB_POOL_MAX` | Optional | _(varies)_ | Alternative cap on the pool size. When both `DB_POOL_SIZE` and `DB_POOL_MAX` are set, check the application module for precedence. |
| `DB_POOL_CHECK_INTERVAL_MS` | Optional | _(varies)_ | Interval in milliseconds between pool health checks. |
| `DB_POOL_WAIT_ALERT` | Optional | _(varies)_ | Threshold (milliseconds or count) beyond which the pool emits a wait-time alert. |
| `DB_POOL_WARN_THRESHOLD` | Optional | _(varies)_ | Percentage of pool capacity at which a warning is logged (e.g. `0.8` for 80 %). |
| `DB_MAX_CONNECTIONS` | Optional | _(varies)_ | Hard upper bound on connections across all pool instances. |
| `DB_ADMIN_RESERVED_CONNECTIONS` | Optional | _(varies)_ | Connections reserved for administrative queries; not available to the regular pool. |
| `DB_STATEMENT_TIMEOUT_MS` | Optional | _(varies)_ | Default query timeout in milliseconds. Queries exceeding this limit are cancelled. |
| `DB_INTERACTIVE_STATEMENT_TIMEOUT_MS` | Optional | _(varies)_ | Statement timeout for interactive (user-initiated) queries. |
| `DB_MAINTENANCE_STATEMENT_TIMEOUT_MS` | Optional | _(varies)_ | Statement timeout for maintenance queries (vacuums, schema migrations). |
| `DB_MAINTENANCE_TIMEOUT_MS` | Optional | _(varies)_ | Overall timeout for maintenance operations. |
| `DB_INIT_RETRIES` | Optional | _(varies)_ | Number of times the application retries connecting to the database on startup before aborting. |
| `DB_INIT_RETRY_DELAY_MS` | Optional | _(varies)_ | Delay in milliseconds between database connection retries on startup. |
| `POOL_WARN_THRESHOLD` | Optional | _(varies)_ | Legacy alias; prefer `DB_POOL_WARN_THRESHOLD`. |
| `PURGE_RETENTION_DAYS` | Optional | _(varies)_ | Age in days beyond which soft-deleted records are eligible for hard deletion. |
| `ARCHIVE_ENCRYPTION_KEY` | Optional | _(none)_ | 🔒 Key used to encrypt archived database records at rest. |

### Redis

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `REDIS_URL` | Conditional | `redis://127.0.0.1:6379` | 🔒 Redis connection string. Must start with `redis://` or `rediss://` (enforced by `checkDeploymentEnv`). **Required when `NODE_ENV=production`** (startup fails without it). Also required whenever any of `ENABLE_IDEMPOTENCY`, `ENABLE_RATE_LIMITER`, `ENABLE_FEDERATION_CACHE`, or `ENABLE_WEBHOOK_WORKER` are enabled — a startup warning is emitted if those flags are on without a Redis URL. The default is a local-only bootstrap value. |
| `REDIS_CONNECT_TIMEOUT_MS` | Optional | _(varies)_ | Maximum time in milliseconds to wait for a Redis connection to be established. |
| `REDIS_COMMAND_TIMEOUT_MS` | Optional | _(varies)_ | Maximum time in milliseconds to wait for a Redis command to complete. |
| `REDIS_MAX_RETRIES_PER_REQUEST` | Optional | _(varies)_ | Number of times a Redis command is retried on failure before the promise is rejected. |
| `REDIS_ENABLE_OFFLINE_QUEUE` | Optional | _(varies)_ | When `true`, commands are queued while Redis is disconnected and flushed on reconnect. When `false`, commands fail immediately while disconnected. |
| `IDEMPOTENCY_RETENTION_HOURS` | Optional | _(varies)_ | How long idempotency keys are retained in Redis before expiry. Requires `ENABLE_IDEMPOTENCY=true`. |
| `SIGNER_CACHE_TTL_MS` | Optional | _(varies)_ | TTL in milliseconds for cached transaction signer data in Redis. |
| `STATS_CACHE_TTL_MS` | Optional | _(varies)_ | TTL in milliseconds for cached statistics responses in Redis. |

### Stellar network

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `STELLAR_NETWORK` | **Required** | _(none)_ | Stellar network the backend targets. Accepted values: `testnet`, `mainnet`, `futurenet`, `standalone` (enforced by `checkDeploymentEnv`). When `NODE_ENV=production`, must be `mainnet`. |
| `STELLAR_NETWORK_PASSPHRASE` | Optional | _(derives from `STELLAR_NETWORK`)_ | Network passphrase override. When set, takes precedence over the passphrase derived from `STELLAR_NETWORK`. |
| `HORIZON_URL` | Optional | `https://horizon-testnet.stellar.org` | Base URL of the Horizon server. The application falls back to the testnet URL by default; set to `https://horizon.stellar.org` for mainnet. |
| `HORIZON_BASE` | Optional | _(falls back to `HORIZON_URL`)_ | Alternative Horizon base URL. When both are set, check the application module for precedence. |
| `HORIZON_NETWORK` | Optional | _(derives from `STELLAR_NETWORK`)_ | Explicit network identifier passed to the Horizon client. Normally derived from `STELLAR_NETWORK`. |
| `HORIZON_FETCH_TIMEOUT_MS` | Optional | _(varies)_ | Timeout in milliseconds for Horizon HTTP requests. |
| `HORIZON_RECONNECT_MAX_MS` | Optional | _(varies)_ | Maximum back-off delay in milliseconds between Horizon stream reconnect attempts. |
| `HORIZON_DEDUPE_TTL_MS` | Optional | _(varies)_ | TTL in milliseconds for the Horizon event deduplication cache. |
| `HORIZON_DEDUPE_MAX_ENTRIES` | Optional | _(varies)_ | Maximum number of entries in the Horizon event deduplication cache. |
| `SOROBAN_RPC_URL` | Optional | `https://soroban-testnet.stellar.org` | Base URL of the Soroban RPC endpoint. |
| `SOROBAN_SECRET_KEY` | Optional | _(none)_ | 🔒 Stellar secret key (starts with `S`) used for Soroban contract invocations. |
| `STELLAR_SECRET_KEY` | Optional | _(none)_ | 🔒 Stellar secret key used for transaction signing. |
| `NETWORK_PASSPHRASE` | Optional | _(derives from `STELLAR_NETWORK`)_ | Direct network passphrase override for the Stellar SDK. |
| `CONTRACT_ID` | Optional | _(none)_ | Soroban contract ID (C-address) for the main payment contract. |
| `PAYMENT_ROUTER_CONTRACT_ID` | Optional | _(none)_ | Soroban contract ID for the batch payment router contract. |
| `CONTRACT_INTERFACE_PATH` | Optional | _(varies)_ | Filesystem path to the compiled contract interface JSON used by the backend SDK bindings. |
| `PLATFORM_TREASURY` | Optional | _(none)_ | Stellar account address (G-address) for the platform treasury. |
| `STELLAR_TAG_DOMAIN` | Optional | _(none)_ | Domain used for Stellar name-tag federation lookups (e.g. `example.com`). |
| `STELLAR_CURSOR_TABLE` | Optional | _(varies)_ | Database table name used to store the Horizon event cursor position. |
| `POLL_INTERVAL_MS` | Optional | _(varies)_ | Interval in milliseconds between Horizon polling cycles. |
| `MAX_INFLIGHT_ACCOUNT_LOOKUPS` | Optional | _(varies)_ | Maximum number of concurrent Horizon account-info requests. |
| `HEALTH_HORIZON_TIMEOUT_MS` | Optional | _(varies)_ | Timeout in milliseconds for the Horizon liveness check in the `/health` endpoint. |

### Rate limiting

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `RATE_LIMIT_ANONYMOUS` | Optional | `60` | Requests allowed per window for unauthenticated callers. Must be a positive integer. |
| `RATE_LIMIT_AUTHENTICATED` | Optional | `600` | Requests allowed per window for authenticated callers (valid `X-Api-Key`). Must be a positive integer. This is the fallback for API keys without an explicit policy. |
| `RATE_LIMIT_WINDOW_MS` | Optional | `60000` | Window length in milliseconds for the default rate limit buckets. Must be a positive integer. |
| `RATE_LIMIT_API_KEY_MAX` | Optional | `10000` | Upper bound on the per-API-key request limit. Per-key policies with a limit above this value are rejected with a validation error. |
| `RATE_LIMIT_API_KEY_MAX_WINDOW_MS` | Optional | `3600000` | Upper bound on the per-API-key window in milliseconds (default 1 hour). Per-key policies with a window above this value are rejected. |
| `RATE_LIMIT_API_KEY_DEFAULT` | Optional | _(falls back to `RATE_LIMIT_AUTHENTICATED`)_ | Default requests-per-window for API keys without an explicit policy, when you want a value different from `RATE_LIMIT_AUTHENTICATED`. |
| `RATE_LIMIT_API_KEY_BURST_DEFAULT` | Optional | _(varies)_ | Default burst allowance for API keys without an explicit policy. |
| `RATE_LIMIT_API_KEY_WINDOW_MS` | Optional | _(falls back to `RATE_LIMIT_WINDOW_MS`)_ | Default window length for API keys without an explicit policy. |

### CORS

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `CORS_ALLOWED_ORIGINS` | Optional | _(none)_ | Comma-separated origin allowlist for cross-origin requests (see [Server](#server) table). |
| `ORIGIN_CACHE_TTL_MS` | Optional | `300000` | TTL in milliseconds for the allowed-origins cache (see [Server](#server) table). |

### Feature flags (Redis-dependent)

All four flags accept `true`, `1`, `yes`, or `on` as truthy values. When a flag is enabled without `REDIS_URL` being set, `checkEnv` emits a startup **warning** (not an error) naming all enabled flags.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ENABLE_IDEMPOTENCY` | Optional | `false` | Enables the Redis-backed idempotency layer. Requests with an `Idempotency-Key` header will replay cached responses. Requires `REDIS_URL`. |
| `ENABLE_RATE_LIMITER` | Optional | `false` | Enables Redis-backed distributed rate limiting. Without this flag the in-process rate limiter is used instead. Requires `REDIS_URL`. |
| `ENABLE_FEDERATION_CACHE` | Optional | `false` | Enables Redis caching of Stellar federation lookup responses. Without this flag, lookups are uncached. Requires `REDIS_URL`. |
| `ENABLE_WEBHOOK_WORKER` | Optional | `false` | Enables the Redis-backed webhook delivery worker. Without this flag, webhook delivery is disabled. Requires `REDIS_URL`. |

### Webhook worker

The webhook worker is activated by `ENABLE_WEBHOOK_WORKER=true` and configured by the variables below.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `WEBHOOK_SCHEDULER_POLL_MS` | Optional | _(varies)_ | Interval in milliseconds between scheduler polls for new webhook jobs. |
| `WEBHOOK_SCHEDULER_BATCH_SIZE` | Optional | _(varies)_ | Number of webhook jobs dequeued per scheduler poll. |
| `WEBHOOK_CONCURRENCY` | Optional | _(varies)_ | Total number of webhook delivery jobs that may run concurrently. |
| `WEBHOOK_CONCURRENCY_KEY_PREFIX` | Optional | _(varies)_ | Redis key prefix used for webhook concurrency slots. |
| `WEBHOOK_CONCURRENCY_LEASE_TTL_MS` | Optional | _(varies)_ | TTL in milliseconds for each concurrency slot lease in Redis. |
| `WEBHOOK_DELIVERY_LEASE_MS` | Optional | _(varies)_ | Duration in milliseconds a delivery lease is held in Redis to prevent duplicate delivery. |
| `WEBHOOK_DESTINATION_CONCURRENCY` | Optional | _(varies)_ | Default maximum concurrent deliveries to a single destination endpoint. |
| `WEBHOOK_MAX_CONCURRENCY_PER_DESTINATION` | Optional | _(varies)_ | Hard cap on concurrent deliveries per destination. |
| `WEBHOOK_DESTINATION_CONCURRENCY_OVERRIDES` | Optional | _(none)_ | JSON map of `{"<destination>": <limit>}` overriding per-destination concurrency for specific endpoints. |
| `WEBHOOK_DESTINATION_DEFER_MS` | Optional | _(varies)_ | Back-off in milliseconds before retrying when a destination is at its concurrency limit. |
| `WEBHOOK_DESTINATION_SLOT_TTL_MS` | Optional | _(varies)_ | TTL in milliseconds for per-destination concurrency slots in Redis. |
| `WEBHOOK_DESTINATION_SLOT_WAIT_MS` | Optional | _(varies)_ | Maximum time in milliseconds to wait for a destination slot before failing the delivery. |
| `WEBHOOK_RETRY_BASE_MS` | Optional | _(varies)_ | Initial delay in milliseconds for exponential back-off on failed deliveries. |
| `WEBHOOK_RETRY_FACTOR` | Optional | _(varies)_ | Multiplier applied to the retry delay on each successive failure. |
| `WEBHOOK_RETRY_MAX_MS` | Optional | _(varies)_ | Maximum delay in milliseconds between retries. |
| `WEBHOOK_RETRY_AFTER_MAX_MS` | Optional | _(varies)_ | Maximum value honoured from a `Retry-After` header on a 429 response. |
| `WEBHOOK_DLQ_MAX_AGE_DAYS` | Optional | _(varies)_ | Age in days after which dead-letter-queue entries are purged. |
| `WORKER_REPLICAS` | Optional | _(varies)_ | Number of worker replicas in the deployment. Used for concurrency scaling calculations. |

### Export worker

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `EXPORT_ARTIFACT_DIR` | Optional | _(varies)_ | Filesystem directory where export artifacts are written before upload. |
| `EXPORT_ARTIFACT_TTL_MS` | Optional | _(varies)_ | TTL in milliseconds for export artifacts before they are cleaned up. |
| `EXPORT_CLEANUP_INTERVAL_MS` | Optional | _(varies)_ | Interval in milliseconds between export artifact cleanup passes. |
| `EXPORT_MAX_PAGES` | Optional | _(varies)_ | Maximum number of pages fetched per export job. |
| `EXPORT_PAGE_SIZE` | Optional | _(varies)_ | Number of records per page in an export job. |
| `EXPORT_PROGRESS_INTERVAL_MS` | Optional | _(varies)_ | Interval in milliseconds between export progress-event emissions. |
| `EXPORT_WORKER_CONCURRENCY` | Optional | _(varies)_ | Maximum number of export jobs running concurrently. |

### Admin

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ADMIN_ADDRESS` | Optional | _(none)_ | Stellar account address (G-address) used for admin-initiated transactions. |
| `ADMIN_EXPORT_MAX_ROWS` | Optional | _(varies)_ | Maximum number of rows an admin export job may return. |
| `ADMIN_TEST_TOKEN` | Optional | _(none)_ | 🔒 Admin bearer token used in test environments only. Never set in production. |
| `TEST_ADMIN_API_KEY` | Optional | _(none)_ | 🔒 Admin API key for the `api-test` Docker Compose service on port 5001. Generate locally; never commit. Set by CI from a rotated secret; see `backend-tests.yml`. |
| `METRICS_TOKEN` | Optional | _(none)_ | 🔒 Bearer token required to access Prometheus metrics endpoints. |

### Observability

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `SENTRY_DSN` | Optional | _(none)_ | 🔒 Sentry Data Source Name. When set, unhandled exceptions and errors are reported to Sentry. When absent, Sentry is not initialised. Treated as a secret: its value is never printed in drift reports. |
| `OTEL_SERVICE_NAME` | Optional | _(varies)_ | OpenTelemetry service name tag attached to all emitted traces and spans. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Optional | _(none)_ | OTLP collector endpoint (e.g. `http://collector:4317`). When absent, OTLP export is disabled. |
| `ZIPKIN_ENDPOINT` | Optional | _(none)_ | Zipkin-compatible trace exporter endpoint. When absent, Zipkin export is disabled. |
| `STATS_QUERY_TIMEOUT_MS` | Optional | _(varies)_ | Timeout in milliseconds for statistics aggregate queries. |
| `STATS_QUERY_DEADLINE_MS` | Optional | _(varies)_ | Absolute deadline in milliseconds for the full statistics endpoint response. |
| `MEMORY_LEAK_THRESHOLD_MB` | Optional | _(varies)_ | Heap growth in megabytes that triggers a memory-leak warning. |
| `CANARY_VERSION` | Optional | _(none)_ | Version tag for the canary deployment slot. |
| `CANARY_TRAFFIC_SHARE` | Optional | _(varies)_ | Fraction (0–1) of traffic routed to the canary. |
| `CANARY_ERROR_RATE_THRESHOLD` | Optional | _(varies)_ | Error rate above which the canary is automatically rolled back. |
| `CANARY_LATENCY_P` | Optional | _(varies)_ | Latency percentile (e.g. `99`) used for the canary latency check. |
| `CANARY_EVALUATION_WINDOW_MS` | Optional | _(varies)_ | Time window in milliseconds over which canary metrics are evaluated. |

### Log retention (per-service)

`envCheck.js` validates log retention settings for four container services: `api`, `worker`, `postgres`, and `redis`. Each service has two optional override variables. Invalid values cause a startup failure.

| Variable pattern | Required | Default | Description |
| --- | --- | --- | --- |
| `LOG_MAX_SIZE_<SERVICE>` | Optional | `10m` | Maximum size of a single log file for the named service. Must match `/^\d+[kmg]$/i` (e.g. `10m`, `500k`, `1g`). Zero and non-positive values are rejected. Valid service names: `API`, `WORKER`, `POSTGRES`, `REDIS`. |
| `LOG_MAX_FILE_<SERVICE>` | Optional | `3` | Maximum number of rotated log files kept for the named service. Must be an integer between 1 and 100 inclusive. |

**Example:** `LOG_MAX_SIZE_API=20m`, `LOG_MAX_FILE_API=5`.

### Circuit breaker

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `CB_THRESHOLD` | Optional | _(varies)_ | Failure rate (0–1) at which the circuit breaker opens. |
| `CB_FAILURE_THRESHOLD` | Optional | _(varies)_ | Consecutive failure count that opens the circuit. |
| `CB_SUCCESS_THRESHOLD` | Optional | _(varies)_ | Consecutive successes needed in half-open state before the circuit closes again. |
| `CB_TIMEOUT_MS` | Optional | _(varies)_ | Request timeout in milliseconds used by the circuit breaker to detect slow failures. |
| `CB_RECOVERY_TIMEOUT_MS` | Optional | _(varies)_ | Time in milliseconds the circuit stays open before moving to half-open. |
| `CB_RESET_TIMEOUT_MS` | Optional | _(varies)_ | Time in milliseconds after which a half-open circuit resets its success counter. |

### Bulkhead

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `BULKHEAD_CONCURRENCY` | Optional | _(varies)_ | Maximum number of requests allowed to execute concurrently through the bulkhead. |
| `BULKHEAD_QUEUE_DEPTH` | Optional | _(varies)_ | Maximum number of requests that may queue behind the bulkhead. Requests beyond this limit are rejected immediately. |
| `BULKHEAD_QUEUE_TIMEOUT_MS` | Optional | _(varies)_ | Maximum time in milliseconds a request waits in the bulkhead queue before being rejected. |

### Migration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MIGRATION_POLICY` | Optional | `warn` | Controls how `startup.sh` handles pending or failed migrations. `strict` aborts startup; `warn` logs a warning and continues; `off` skips the migration check entirely. |
| `MIGRATION_MANIFEST_PATH` | Optional | _(varies)_ | Path to the Prisma migration manifest file, used by the migration runner. |
| `MIGRATION_DRAIN_MARKER` | Optional | _(varies)_ | Redis or filesystem key used to signal that a migration drain is in progress. |
| `MIGRATION_REPLICAS` | Optional | _(varies)_ | Number of replicas participating in a coordinated rolling migration. |
| `MIGRATION_CHECK_TIMEOUT_MS` | Optional | _(varies)_ | Timeout in milliseconds for the pre-migration health check. |
| `MIGRATION_CHECK_RETRIES` | Optional | _(varies)_ | Number of times the migration health check is retried before aborting. |
| `MIGRATION_CHECK_RETRY_DELAY_MS` | Optional | _(varies)_ | Delay in milliseconds between migration check retries. |
| `MIGRATION_PREFLIGHT_RETRIES` | Optional | _(varies)_ | Number of times the preflight check is retried before the migration is aborted. |
| `MIGRATION_PREFLIGHT_RETRY_DELAY_MS` | Optional | _(varies)_ | Delay in milliseconds between preflight retries. |

### Deployment / rollout

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DEPLOY_TARGET` | Optional | _(none)_ | Named deploy target (e.g. `staging`, `production`). Used to label deploy audit records and to select environment-specific configuration. |
| `MONITORING_REPLICAS` | Optional | _(varies)_ | Number of monitoring sidecars in the deployment. |
| `AUDIT_LOG_HMAC_KEY` | Optional | _(none)_ | 🔒 HMAC key used to sign audit log entries. |
| `AUDIT_LOG_HMAC_KEY_ID` | Optional | _(none)_ | Identifier for the active HMAC key (non-secret). Used for key rotation: log readers look up the key by this ID. |
| `AUDIT_LOG_HMAC_PREVIOUS_KEY` | Optional | _(none)_ | 🔒 Previous HMAC key retained during key rotation so older log entries can still be verified. |
| `AUDIT_LOG_HMAC_PREVIOUS_KEY_ID` | Optional | _(none)_ | Identifier for the previous HMAC key (non-secret). |

---

## Dashboard (`payment-dashboard`)

> **[!NOTE]**
> All `VITE_*` variables are **baked into the JavaScript bundle at build time** by Vite. Changing their values in `.env` without running `vite build` again has no effect on a deployed build.

Copy `payment-dashboard/.env.example` to `payment-dashboard/.env` and adjust the values before starting the dev server or building.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `VITE_API_BASE` | Optional | `https://stellar-tags.onrender.com` | Base URL of the backend API. The dashboard prefixes every API request with this URL. If unset in `.env`, `src/api/baseUrl.ts` falls back to the production Render URL — set this explicitly for local development (e.g. `http://localhost:3000`). |
| `VITE_STELLAR_NETWORK` | Optional | _(inferred from `VITE_API_BASE`)_ | Stellar network the dashboard displays. Accepted values: `testnet` or `mainnet` (case-insensitive). Drives the persistent network badge in the dashboard header. Any unrecognized value causes the badge to infer the network from `VITE_API_BASE` and logs a console warning. When unset, the same inference and warning apply. Must match the network the backend API actually targets; a mismatch mislabels the network badge. |
| `VITE_NETWORK` | Optional | _(inferred)_ | Alternative network identifier read by `NetworkBadge` and `App.tsx`. When set, takes precedence over `VITE_STELLAR_NETWORK` in some components. Prefer `VITE_STELLAR_NETWORK` for explicit configuration; `VITE_NETWORK` is a lower-level fallback. |
| `VITE_DEBUG` | Optional | `false` | When set to `'true'`, enables verbose debug logging from `src/logger.js`. Any other value or absence disables debug logs. Only meaningful during development; do not set in production builds. |

---

## Shared / root (bootstrap and drift detection)

These variables live in the root `.env` / `.env.example` and are used by the local development bootstrap and the `npm run env:drift` tooling.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `LOCAL_DB_PORT` | Optional | `5432` | Host port mapped to the local Postgres container started by `npm run dev:bootstrap`. The bootstrap fails fast if this port is already in use. |
| `LOCAL_REDIS_PORT` | Optional | `6379` | Host port mapped to the local Redis container started by `npm run dev:bootstrap`. |
| `BOOTSTRAP_READY_TIMEOUT_SECONDS` | Optional | `60` | Total seconds `dev:bootstrap` waits for each service (Postgres, Redis) to become healthy before failing. |
| `BOOTSTRAP_READY_INTERVAL_SECONDS` | Optional | `2` | Seconds between readiness probes while waiting for services to start. |

---

## CI / workflow-only

These variables are injected by the GitHub Actions runner and are never set by operators or developers. They appear in `scripts/deploy.js` and workflow files for audit trail and provenance purposes.

| Variable | Source | Description |
| --- | --- | --- |
| `CI` | Runner | Set to `true` by GitHub Actions (and most CI systems). Guards CI-only code paths. |
| `GITHUB_SHA` | Runner | Full commit SHA being built. Used in deploy audit records and SBOM provenance. |
| `GITHUB_REPOSITORY` | Runner | `owner/repo` string. Recorded in deploy audit records. |
| `GITHUB_WORKFLOW_REF` | Runner | Full ref of the workflow file. Recorded in deploy audit records. |
| `GITHUB_RUN_ID` | Runner | Unique run identifier. Used as `buildId` and recorded in deploy audit records. |
| `GITHUB_RUN_ATTEMPT` | Runner | Attempt number for the current run. Recorded in deploy audit records. |
| `GITHUB_JOB` | Runner | Current job name. Recorded in deploy audit records. |
| `GITHUB_ACTOR` | Runner | Username that triggered the run. Used as `deployedBy` in deploy audit records. |
| `VISUAL_TEST_BASE_URL` | CI / local | Base URL for visual regression tests. |
| `VISUAL_TEST_PORT` | CI / local | Port the visual test server listens on. |
| `MEMORY_TEST_REQUESTS` | CI | Number of requests used in the memory-leak regression test. |
| `MEMORY_TEST_POOL_GROWTH` | CI | Allowed heap growth (MB) in the memory-leak test before the test fails. |

---

## Credential rotation exercise

These variables configure the **scheduled credential rotation drill**. The drill rotates throwaway credentials in a **non-production environment only**.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ROTATION_EXERCISE_ENVIRONMENT` | Optional | `local` | Target environment for the rotation drill. Must be a non-production value such as `development`, `staging`, or `local`. The value `production` is explicitly rejected. |
| `ROTATION_EXERCISE_DRY_RUN` | Optional | `true` | When `true`, the drill reports what it would do without mutating any credentials. Set to `false` to perform a real rotation against the isolated non-production environment. |

> **[!NOTE]**
> The rotation drill refuses to run when `ROTATION_EXERCISE_ENVIRONMENT` is set to `production` or when the configured URLs resolve to a non-local host. These guards are deliberate; do not bypass them.

---

## Secrets and redaction

The following naming patterns cause a variable to be treated as a secret by the drift-detection engine (`config/envCheck.js → isSecretKey`). Secret values are **never printed, logged, or included in JSON drift output**; they are reported as `<redacted sha256:xxxxxxxxxxxx>`.

**A variable is classified as a secret if its name matches any of these patterns:**

- `SECRET`
- `PASSWORD` or `PASSWD`
- `TOKEN`
- `PRIVATE`
- `CREDENTIAL`
- `API_KEY` or `ACCESS_KEY`
- `SIGNING`
- Ending in `_DSN`
- Exactly `DATABASE_URL`, `REDIS_URL`, or `SENTRY_DSN`

**Exception:** values that are boolean-like or short enum strings (`true`, `false`, `yes`, `no`, `on`, `off`, `0`, `1`, `development`, `staging`, `production`, `test`) are compared verbatim even when the key name matches a secret pattern.

In drift comparisons, secrets are compared by a salted SHA-256 hash of their value, not by the value itself. This means drift detection can tell whether two targets share the same secret without exposing what the secret is.

> **[!NOTE]**
> Drift output is safe to paste into issue trackers and CI logs. It will never contain credential values, only key names and redacted placeholders.

---

## Environment-specific behavior

| Variable | Development | Staging | Production |
| --- | --- | --- | --- |
| `NODE_ENV` | `development` | `staging` | `production` |
| `STELLAR_NETWORK` | `testnet` or `standalone` | `testnet` | `mainnet` (required by `checkDeploymentEnv`) |
| `DATABASE_URL` | Local Postgres (bootstrap default) | Staging database | Production database (must not match bootstrap default) |
| `DIRECT_DATABASE_URL` | Local Postgres (bootstrap default) | Staging database | Production database |
| `REDIS_URL` | Local Redis (bootstrap default); optional | Recommended | **Required** (`checkDeploymentEnv` errors if absent when `NODE_ENV=production`) |
| `LOG_LEVEL` | `debug` (default) | `info` (recommended) | `info` (default when `NODE_ENV=production`) |
| `HORIZON_URL` | `https://horizon-testnet.stellar.org` (default) | Testnet URL | `https://horizon.stellar.org` |
| `SOROBAN_RPC_URL` | `https://soroban-testnet.stellar.org` (default) | Testnet RPC | Mainnet RPC |
| `TRUSTED_PROXIES` | Empty (safe default) | Load balancer IPs/CIDRs | Load balancer IPs/CIDRs |
| `JWT_SECRET` | Any ≥ 32-char string | Unique random secret | Unique random secret; placeholder values (`changeme`, etc.) are rejected |
| `MIGRATION_POLICY` | `warn` (default) | `strict` (recommended) | `strict` (recommended) |
| `VITE_API_BASE` (dashboard) | `http://localhost:3000` | Staging API URL | Production API URL |
| `VITE_STELLAR_NETWORK` (dashboard) | `testnet` | `testnet` | `mainnet` |
| `ROTATION_EXERCISE_ENVIRONMENT` | `local` or `development` | `staging` | Not applicable (rejected) |

**Bootstrap guard:** `npm run dev:bootstrap` refuses to run when `NODE_ENV=production` or when `DATABASE_URL` resolves to a production-looking host. This guard is enforced in `config/envCheck.js → checkNotProduction` and must not be bypassed.

---

## Drift detection

Drift detection compares a deploy target's environment file against the canonical baseline (`.env.example`) to catch missing, extra, or malformed configuration before rollout.

**Running the check:**

```bash
# Compare a staging env file against the baseline
npm run env:drift -- --target path/to/staging.env

# Compare with a custom baseline and produce JSON output
npm run env:drift -- --target path/to/staging.env --baseline .env.example --json
```

**What is compared:**

- **Key presence:** keys in the baseline that are absent from the target are reported as `missing`; keys in the target not declared in the baseline are reported as `extra`.
- **Value shape (non-secrets):** whether the value is empty or fails basic format validation (numeric, URL, boolean).
- **Secrets:** compared by presence and non-emptiness only. Values are never printed; mismatches show `<redacted sha256:xxxxxxxxxxxx>`.

**Exit codes:**

| Code | Meaning |
| --- | --- |
| `0` | No drift detected. |
| `1` | Drift detected: missing keys, extra keys, or invalid value shape. |
| `2` | Invalid invocation or unreadable baseline / target file. |

**Operational notes:**

- Never commit real target files to the repository. Pass them by path at check time.
- The values in `.env.example` are local-only bootstrap defaults and are not expected to match any deployed environment.
- Drift output is safe to include in pull request comments and CI logs.

---

## Backward compatibility

Adding a new variable to `.env.example` immediately makes it **required** for every deploy target on the next drift check. The check exits with code `1` for any target that does not declare the new key.

To maintain a clean rollout:

1. Add the variable to `.env.example` with a safe default value and a comment explaining its purpose.
2. Update all deploy target environment files (staging, production) **in the same rollout**, before or at the same time the code that reads the variable is deployed.
3. Update this document in the same pull request.
4. If the variable is optional, give it a default in the application code so that existing environments continue to work without an immediate configuration update.

Removing or renaming an environment variable is a breaking change for any operator who has set it. Follow the [deprecation and rollout](../CONTRIBUTING.md#deprecation-and-rollout) process: announce the change, support both the old and new names for the deprecation window, then remove the old name.
