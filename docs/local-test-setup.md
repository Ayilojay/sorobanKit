# Local Test Setup Guide

This guide is the canonical reference for running tests locally in each workspace of this repository. It documents the actual test entry points, prerequisites, environment variables, service dependencies, cleanup steps, and environment-specific behavior as implemented today.

If you change a test script, a Compose profile, or a bootstrap default, update this file in the same pull request. `tests/docs-local-test-setup.test.js` verifies that every npm script referenced here exists in the corresponding `package.json`, so drift will fail CI.

## Contents

- [Repository layout](#repository-layout)
- [Prerequisites](#prerequisites)
- [Root workspace](#root-workspace)
- [payment-dashboard workspace](#payment-dashboard-workspace)
- [stellar-payment-platform workspace](#stellar-payment-platform-workspace)
- [Integration tests (`tests/integration/run.sh`)](#integration-tests-testsintegrationrunsh)
- [Docker Compose profiles](#docker-compose-profiles)
- [Environment variables (`.env.example`)](#environment-variables-envexample)
- [Environment-specific behavior](#environment-specific-behavior)
- [Cleanup and reset](#cleanup-and-reset)
- [Troubleshooting](#troubleshooting)

## Repository layout

| Path | Purpose |
| --- | --- |
| `package.json` | Root scripts for unit, integration, property, CI tooling, contract builds, and local bootstrap. |
| `payment-dashboard/package.json` | Dashboard unit, accessibility, visual, CI, API contract, and bundle-budget checks. |
| `stellar-payment-platform/startup.sh` | API startup script: Prisma CLI resolution, database wait, migration runner. |
| `tests/integration/run.sh` | Integration test runner against a local standalone Stellar network. |
| `docker-compose.yml` | Service definitions and profiles (`dev`, `full`, `test`, `integration`, `preview`). |
| `.env.example` | Local-only bootstrap defaults and port overrides. |

## Prerequisites

- **Node.js**: use the version pinned in `.nvmrc` / `engines` in the root `package.json`. Install dependencies with `npm ci` at the repository root and in each workspace you intend to test.
- **Docker** with the Compose v2 plugin (`docker compose`). Required for any test that uses a Compose profile.
- **Git Bash / WSL / a POSIX shell** for `stellar-payment-platform/startup.sh` and `tests/integration/run.sh`.
- **PostgreSQL client tools** are not required; all database access goes through the containers or the Prisma CLI bundled with the workspace.

## Root workspace

Scripts are defined in the root `package.json`.

| Script | What it does | Services required |
| --- | --- | --- |
| `npm run test:unit` | Runs unit tests across the repository. No external services. | None |
| `npm run test:integration` | Runs integration tests. Delegates to `tests/integration/run.sh`, which brings up the `integration` Compose profile. | Docker (`integration` profile) |
| `npm run test:property` | Runs property-based tests. No external services. | None |
| `npm run test:ci-tooling` | Tests the CI helper tooling itself. No external services. | None |
| `npm run ci:check` | Aggregate local CI gate: lint, type checks, and the test suites above. | Docker if integration tests are included |
| `npm run contract:build` | Builds contract artifacts/bindings consumed by the API and dashboard. Run before tests that depend on generated bindings. | None |
| `npm run dev:bootstrap` | Bootstraps a local development environment from `.env.example` defaults. Refuses to run against non-local hosts or with `NODE_ENV=production`. | Docker (`dev` profile) |

Typical local sequence:

```bash
npm ci
cp .env.example .env
npm run dev:bootstrap
npm run test:unit
npm run test:property
npm run test:ci-tooling
npm run contract:build
npm run test:integration
```

### Required environment variables (root)

Copy `.env.example` to `.env` and adjust only what you need. The defaults are local-only:

- `LOCAL_DB_PORT` — host port mapped to the local Postgres container (default in `.env.example`).
- `LOCAL_REDIS_PORT` — host port mapped to the local Redis container.
- `BOOTSTRAP_READY_TIMEOUT_SECONDS` — how long `dev:bootstrap` waits for services to become ready before failing.

`dev:bootstrap` refuses to run when the target host is not local or when `NODE_ENV=production`; this is intentional and should not be bypassed.

## payment-dashboard workspace

Scripts are defined in `payment-dashboard/package.json`. Run them from `payment-dashboard/` after `npm ci` in that directory.

| Script | What it does | Services required |
| --- | --- | --- |
| `npm test` | Unit/component tests for the dashboard. | None |
| `npm run test:a11y` | Accessibility checks. | None (uses a local test server) |
| `npm run test:visual` | Visual regression snapshots. | None (uses a local test server) |
| `npm run test:ci` | Dashboard CI gate: unit, a11y, visual, and budget checks. | None |
| `npm run api:check` | Validates the dashboard against the API contract. Run `npm run contract:build` at the root first. | None |
| `npm run budget` | Enforces bundle-size budgets. | None |

Typical local sequence:

```bash
cd payment-dashboard
npm ci
npm test
npm run test:a11y
npm run test:visual
npm run api:check
npm run budget
npm run test:ci
```

Visual snapshots are platform-sensitive. Generate or update baselines on the same OS/architecture used by CI; do not commit snapshots produced on a different platform.

## stellar-payment-platform workspace

The API workspace is started locally through `stellar-payment-platform/startup.sh`. The script:

1. Resolves the Prisma CLI from the workspace's local `node_modules` (it does not rely on a globally installed `prisma`).
2. Waits for the database to accept connections, bounded by a wait timeout; it fails fast with a clear message if the database never becomes ready.
3. Runs migrations through the migration runner.
4. Honors `MIGRATION_POLICY=strict`: when set, any pending or failed migration aborts startup instead of being skipped.

Run the API against the `dev` profile:

```bash
docker compose --profile dev up -d
cd stellar-payment-platform
npm ci
MIGRATION_POLICY=strict ./startup.sh
```

Required environment variables for the API workspace are the database connection settings from `.env` (see `.env.example`). Do not commit real credentials; `.env` is local-only.

## Integration tests (`tests/integration/run.sh`)

`tests/integration/run.sh` starts a **local standalone Stellar network** using the `integration` Compose profile, waits for it to be healthy, runs the integration suite against it, and tears the profile down on exit.

```bash
npm run test:integration
# or directly:
./tests/integration/run.sh
```

Notes:

- The integration profile is self-contained; it does not touch the `dev` or `full` profiles.
- The test database used by integration runs starts **empty on every run** — there is no persistent volume for `postgres-test`. Do not expect data from a previous run to be present.
- If a previous run was interrupted, remove leftover containers before retrying (see [Cleanup and reset](#cleanup-and-reset)).

## Docker Compose profiles

`docker-compose.yml` defines the following profiles:

| Profile | Purpose | Notable services |
| --- | --- | --- |
| `dev` | Local development stack (API, database, Redis). | Postgres and Redis on the ports from `LOCAL_DB_PORT` / `LOCAL_REDIS_PORT`. |
| `full` | Full stack including all supporting services. | All services. |
| `test` | Test-oriented services. | `postgres-test` on `127.0.0.1:5433` with **no volume** (empty on every start). |
| `integration` | Local standalone Stellar network for integration tests. | Stellar standalone node plus its dependencies. |
| `preview` | Preview environment services. | Preview-oriented configuration. |

Key facts:

- `postgres-test` binds to `127.0.0.1:5433` and has no persistent volume, so each start is a clean database.
- `api-test` listens on port `5001` and expects `TEST_ADMIN_API_KEY` to be set in the environment. Use a locally generated value; never commit a real key.
- Profiles are opt-in: `docker compose up` without `--profile` starts only the default services.

## Environment variables (`.env.example`)

`.env.example` contains **local-only bootstrap defaults**. Copy it to `.env` and override as needed:

| Variable | Purpose |
| --- | --- |
| `LOCAL_DB_PORT` | Host port for the local Postgres container. |
| `LOCAL_REDIS_PORT` | Host port for the local Redis container. |
| `BOOTSTRAP_READY_TIMEOUT_SECONDS` | Timeout for `dev:bootstrap` readiness checks. |
| `TEST_ADMIN_API_KEY` | Admin key for `api-test` on port `5001`. Generate locally; do not commit. |

Never commit a populated `.env`. If you need a value shaped like a secret in a test, build it at runtime from parts rather than checking in a literal.

## Environment-specific behavior

- **Test database is ephemeral.** `postgres-test` has no volume and starts empty on every run. Tests must create their own fixtures.
- **Bootstrap is local-only.** `npm run dev:bootstrap` refuses non-local hosts and refuses to run with `NODE_ENV=production`. This guard is deliberate; do not disable it.
- **Strict migrations.** With `MIGRATION_POLICY=strict`, `startup.sh` aborts on pending or failed migrations rather than continuing with a stale schema.
- **Prisma CLI resolution.** `startup.sh` uses the workspace-local Prisma CLI. If `npm ci` has not been run in `stellar-payment-platform/`, startup fails with a clear error.
- **Visual snapshots are platform-sensitive.** Generate baselines on the CI platform.
- **Port collisions.** If `LOCAL_DB_PORT`, `LOCAL_REDIS_PORT`, `5433`, or `5001` are already in use, override the corresponding variable or stop the conflicting process.

## Cleanup and reset

Stop and remove containers for a profile:

```bash
docker compose --profile test down
docker compose --profile integration down
docker compose --profile dev down
```

Remove all local containers, networks, and volumes created by this repository (destructive — wipes local dev data):

```bash
docker compose --profile dev --profile full --profile test --profile integration --profile preview down -v
```

Reset local environment files:

```bash
rm -f .env
cp .env.example .env
```

## Troubleshooting

- **`dev:bootstrap` refuses to run** — confirm the target host is local and `NODE_ENV` is not `production`.
- **`startup.sh` cannot find Prisma** — run `npm ci` in `stellar-payment-platform/`.
- **Database wait timeout** — the database did not become ready within the configured timeout; check `docker compose ps` and container logs.
- **Integration tests see stale data** — this should not happen because `postgres-test` has no volume; if it does, run `docker compose --profile test down -v` and retry.
- **Port already in use** — override `LOCAL_DB_PORT` / `LOCAL_REDIS_PORT` or stop the conflicting service.