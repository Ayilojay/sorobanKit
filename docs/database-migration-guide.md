# Database Migration Authoring and Recovery Guide

This guide is the single source of truth for creating, running, and recovering database migrations in this repository. It covers the `stellar-payment-platform` workspace, which owns the Prisma schema and all migration files.

If you change a migration pattern, add a new environment variable related to migrations, or update the startup or migration-runner behavior, update this file in the same pull request.

## Table of Contents

- [1. Authoring a migration](#1-authoring-a-migration)
  - [1.1 Creating a migration file](#11-creating-a-migration-file)
  - [1.2 Naming convention](#12-naming-convention)
  - [1.3 Mandatory header comment](#13-mandatory-header-comment)
  - [1.4 What belongs in a migration](#14-what-belongs-in-a-migration)
  - [1.5 `CREATE TABLE IF NOT EXISTS` vs `CREATE TABLE`](#15-create-table-if-not-exists-vs-create-table)
  - [1.6 Verifying locally before committing](#16-verifying-locally-before-committing)
  - [1.7 Partitioned tables](#17-partitioned-tables)
- [2. Migration safety rules](#2-migration-safety-rules)
  - [2.1 Additive-only preference](#21-additive-only-preference)
  - [2.2 Column renames: three-phase approach](#22-column-renames-three-phase-approach)
  - [2.3 Backward-incompatible changes and compatibility windows](#23-backward-incompatible-changes-and-compatibility-windows)
  - [2.4 Indexes on large tables](#24-indexes-on-large-tables)
  - [2.5 No application logic in migrations](#25-no-application-logic-in-migrations)
- [3. Running migrations locally](#3-running-migrations-locally)
  - [3.1 Prerequisites](#31-prerequisites)
  - [3.2 Bootstrap and migrate](#32-bootstrap-and-migrate)
  - [3.3 Resetting the local database](#33-resetting-the-local-database)
  - [3.4 Verifying migration success](#34-verifying-migration-success)
- [4. Running migrations in CI and staging](#4-running-migrations-in-ci-and-staging)
  - [4.1 How the deploy-testnet workflow handles migrations](#41-how-the-deploy-testnet-workflow-handles-migrations)
  - [4.2 `MIGRATION_POLICY=strict`](#42-migration_policystrict)
  - [4.3 When a migration fails mid-deploy](#43-when-a-migration-fails-mid-deploy)
- [5. Recovery procedures](#5-recovery-procedures)
  - [5a. Migration failed before any rows changed (DDL error)](#5a-migration-failed-before-any-rows-changed-ddl-error)
  - [5b. Migration partially applied (data corruption risk)](#5b-migration-partially-applied-data-corruption-risk)
  - [5c. `MIGRATION_POLICY=strict` blocked the deploy](#5c-migration_policystrict-blocked-the-deploy)
  - [5d. Partition management failures](#5d-partition-management-failures)
- [6. Drift detection](#6-drift-detection)
- [7. Backward compatibility and rollout](#7-backward-compatibility-and-rollout)

---

## 1. Authoring a migration

### 1.1 Creating a migration file

Migrations live in `stellar-payment-platform/prisma/migrations/`. The authoritative toolchain is Prisma Migrate. Run from inside the `stellar-payment-platform/` directory:

```sh
cd stellar-payment-platform
npx prisma migrate dev --name <description_of_change>
```

This command:
1. Diffs the current `prisma/schema.prisma` against the applied migration history.
2. Generates a new SQL file at `prisma/migrations/<timestamp>_<description_of_change>/migration.sql`.
3. Applies the migration to your local development database.

> **Never hand-edit a migration file after it has been applied** to any shared environment (staging or production). Prisma checksums each migration file; a modification will cause `migrate deploy` to refuse to apply subsequent migrations until the mismatch is resolved.

For situations where Prisma cannot generate the correct DDL automatically (for example, a partial index that Prisma does not support), create an empty migration and write the SQL manually:

```sh
npx prisma migrate dev --name <description_of_change> --create-only
# Then edit prisma/migrations/<timestamp>_<description_of_change>/migration.sql
```

The `--create-only` flag generates the file without applying it, so you can inspect and adjust the SQL before it runs.

### 1.2 Naming convention

Prisma prefixes the directory name with a UTC timestamp in the form `YYYYMMDDHHmmss`. The description segment follows the `--name` argument, with spaces replaced by underscores. The resulting directory name pattern is:

```
YYYYMMDDHHMMSS_description_of_change
```

Examples from this repository:

| Directory | Purpose |
| --- | --- |
| `20260626000000_add_memo_fields` | Adds memo type and memo columns to the user registry |
| `20260727000000_add_webhooks` | Creates the webhooks table |
| `20260824000000_add_created_at_username_index` | Adds a composite index for keyset pagination |
| `20260825000000_add_api_keys` | Creates the API keys table with rotation columns |
| `20260929000000_add_webhook_events_index` | Adds a status index to webhook_events |

Keep descriptions short and lowercase, using underscores as separators. The description should name the structural change, not the ticket number. If you want to reference an issue, put it in the header comment inside the SQL file.

### 1.3 Mandatory header comment

Every migration file must begin with a SQL comment block containing:

- **Author**: the GitHub username or name of the author
- **Date**: the UTC date the migration was written (matches the timestamp prefix)
- **Description**: one or two sentences explaining what the migration changes and why
- **Issue**: the issue or PR number, if applicable
- **Reversibility**: whether the change is reversible and, if so, the rollback steps

Template:

```sql
-- Author: <github-username>
-- Date: YYYY-MM-DD
-- Description: <what this migration does and why>
-- Issue: #<number>
-- Reversibility: <reversible — rollback steps> | <irreversible — data loss risk if reversed>
```

Example from the existing codebase style (see `0_init/migration.sql`):

```sql
-- Author: platform-team
-- Date: 2026-06-26
-- Description: Add memo_type and memo columns to username_registry for
--   Stellar federation memo support. Both columns are nullable so existing
--   rows remain valid without a backfill.
-- Issue: #412
-- Reversibility: Reversible. Drop the two columns to undo (safe while
--   no application code reads them in production).
```

### 1.4 What belongs in a migration

**Include:**
- DDL changes: `CREATE TABLE`, `ALTER TABLE`, `CREATE INDEX`, `DROP INDEX`, `DROP TABLE`
- Structural backfills that are part of an expand/backfill/contract sequence (see [Section 2.2](#22-column-renames-three-phase-approach))
- Idempotent reference-data seeds using `INSERT ... ON CONFLICT DO NOTHING` where the data is a structural prerequisite (for example, the role seed in `20260825000000_add_api_keys/migration.sql`)

**Do not include:**
- Production application data seeds (use `stellar-payment-platform/scripts/seed.js` via `npm run db:seed` for development data)
- One-time data corrections that belong in a repair script (see `scripts/repair-payments.js`)
- Business logic encoded as triggers or stored procedures

The distinction: a migration changes the _shape_ of the database. Seeding data into it is an operational concern and belongs outside the migration history.

### 1.5 `CREATE TABLE IF NOT EXISTS` vs `CREATE TABLE`

Use `CREATE TABLE IF NOT EXISTS` only inside **partition management** code (see [Section 1.7](#17-partitioned-tables)), where the same statement may be called repeatedly to provision upcoming partitions.

Use `CREATE TABLE` (without `IF NOT EXISTS`) in every regular Prisma migration. Prisma Migrate tracks which migrations have been applied and will not run the same file twice, so the idempotency guard is unnecessary and masks errors: a plain `CREATE TABLE` that fails because the table already exists means something went wrong with the migration state, which you want to see.

### 1.6 Verifying locally before committing

Before pushing a migration:

1. Make sure your local environment is running:

   ```sh
   # From the repository root
   cp .env.example .env     # once, if .env does not exist
   npm run dev:bootstrap    # starts the dev Postgres and Redis containers
   ```

2. Apply the migration to the local database:

   ```sh
   cd stellar-payment-platform
   npm run prisma:migrate   # runs: prisma migrate dev
   ```

   Or, if you used `--create-only`, apply manually:

   ```sh
   npm run prisma:deploy    # runs: prisma migrate deploy
   ```

3. Confirm the migration is listed as applied (see [Section 3.4](#34-verifying-migration-success)).

4. Regenerate the Prisma client if the schema changed:

   ```sh
   npm run prisma:generate  # runs: prisma generate
   ```

5. Run the workspace tests to confirm nothing regressed:

   ```sh
   npm test                 # from stellar-payment-platform/
   ```

### 1.7 Partitioned tables

The `activity_logs` table is range-partitioned by month. Partitions are **not** created by Prisma migrations; they are provisioned at runtime by the application using two helper functions in `backend/src/services/activityService.js`:

| Helper | Signature | What it returns |
| --- | --- | --- |
| `buildCreatePartitionSql(date, options?)` | `date`: any value accepted by `new Date()`; `options.parent`: table name (default `'activity_log'`) | `CREATE TABLE IF NOT EXISTS <name> PARTITION OF <parent> FOR VALUES FROM (...) TO (...)` |
| `buildDropPartitionSql(date, options?)` | `date`: the month to drop; `options.cutoff`: retention cutoff; `options.parent`: table name | `ALTER TABLE ... DETACH PARTITION ...; DROP TABLE IF EXISTS ...;` or `null` if within retention |

**When to use them vs a regular migration:**

- Use `buildCreatePartitionSql` when the application needs to ensure the partition for the current or next month exists before writing to the parent table. This is a runtime concern, not a schema change.
- Use `buildDropPartitionSql` for retention: drop partitions whose entire range is older than the configured cutoff.
- Use a regular Prisma migration when you change the parent table's structure (add a column, add an index on the parent), or when you need to convert an existing unpartitioned table to a partitioned one.

**Boundaries are UTC.** The helpers compute partition bounds in UTC (`Date.UTC(...)`) so partitioning is stable regardless of the server timezone. When calling these helpers manually or in a script, always pass a UTC date.

Example of provisioning the current and next month's partitions:

```javascript
const { buildCreatePartitionSql } = require('./activityService');
const now = new Date();
const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

const sql1 = buildCreatePartitionSql(now, { parent: 'activity_logs' });
const sql2 = buildCreatePartitionSql(nextMonth, { parent: 'activity_logs' });
// Execute sql1 and sql2 against the database inside a transaction.
```

---

## 2. Migration safety rules

### 2.1 Additive-only preference

Add columns and tables in preference to removing or renaming them. Additive changes are backward compatible: an older version of the application code can still read and write a table that has gained a new nullable column.

The existing migrations demonstrate this pattern. For example, `20260825000000_add_api_keys/migration.sql` adds the rotation columns (`predecessor_id`, `successor_id`, `overlap_expires_at`, `rotated_at`) as nullable `ALTER TABLE ... ADD COLUMN` statements so existing rows remain valid without a backfill.

> **Never drop a column or table in the same migration as the application code change that removes the reference to it.** The old code runs against the new schema during the rolling deploy window, and dropping the column while old replicas are still live causes immediate runtime errors.

### 2.2 Column renames: three-phase approach

A column rename is a breaking change. Use a three-phase rollout across separate releases:

**Phase 1 — expand (this release):**
Add the new column alongside the old one. Both are nullable (or have the same default). The application writes to both columns and reads from the new one with a fallback to the old.

```sql
-- Phase 1 migration
ALTER TABLE "payments" ADD COLUMN "new_column_name" TEXT;
```

**Phase 2 — backfill and dual-write (same or next release):**
Backfill the new column from the old one for existing rows. The application continues writing to both.

```sql
-- Phase 2 migration
UPDATE "payments" SET "new_column_name" = "old_column_name" WHERE "new_column_name" IS NULL;
```

**Phase 3 — contract (a later release, after the full deploy cycle):**
Remove the old column only after all replicas have been upgraded to code that no longer references it.

```sql
-- Phase 3 migration (separate release)
ALTER TABLE "payments" DROP COLUMN "old_column_name";
```

The `0_init/migration.sql` file shows this pattern for the monetary-unit conversion (`#384`): expand (add `amount_units`, `fee_units`), backfill (convert legacy floating-point), contract (drop `amount`, `fee`).

### 2.3 Backward-incompatible changes and compatibility windows

Any change that would cause the previous version of the application code to fail must have a compatibility window of **at least one full deploy cycle** — meaning the old schema (or old column) must remain readable and writable until all instances have been upgraded.

For the testnet environment, one full deploy cycle is defined by the time between the previous deploy completing and the new deploy's health check passing on all replicas.

Document the compatibility window in the migration header comment and in the pull request description so reviewers can assess the overlap period.

### 2.4 Indexes on large tables

Adding an index with the standard `CREATE INDEX` takes a full table lock for the duration. On a large table this causes downtime. Use `CREATE INDEX CONCURRENTLY` instead:

```sql
-- Safe for large tables: does not lock writes
CREATE INDEX CONCURRENTLY "payments_from_address_idx" ON "payments"("from_address");
```

**Implications to document:**

- `CREATE INDEX CONCURRENTLY` cannot run inside a transaction. If Prisma wraps your migration in a transaction (the default), the statement will fail. Add `-- @disable-transactions` as the first line of the migration file to run it outside a transaction.
- A concurrent index build can be interrupted (for example, by a process restart). An interrupted build leaves a partially built index in an `INVALID` state. Check for and clean up invalid indexes after the migration:

  ```sql
  SELECT schemaname, tablename, indexname
  FROM pg_indexes
  WHERE indexname IN (
    SELECT indexrelid::regclass::text
    FROM pg_index
    WHERE NOT indisvalid
  );
  ```

- Concurrent index builds take longer than non-concurrent ones. Plan for the build time on large tables before the deploy window.

### 2.5 No application logic in migrations

Migrations must not encode business rules as triggers, stored procedures, or functions. The reasons:

- Business logic in the database is invisible to the application test suite.
- It makes the schema hard to migrate to another database or version.
- It creates an implicit contract between the database and the application that is not versioned alongside the application code.

Place business logic in the application layer (`stellar-payment-platform/`) where it is tested and versioned.

---

## 3. Running migrations locally

### 3.1 Prerequisites

- **Docker** with Compose v2 (`docker compose`). The local Postgres database runs in the `dev` Compose profile.
- **Node.js** at the version pinned in `.nvmrc` / `package.json#engines`. Run `npm ci` in the repository root and in `stellar-payment-platform/`.
- **No global Prisma CLI required.** `startup.sh` and all npm scripts use the workspace-local Prisma CLI at `stellar-payment-platform/node_modules/.bin/prisma`. Running a globally installed `prisma` risks a version mismatch.

### 3.2 Bootstrap and migrate

```sh
# 1. Copy local env defaults (once)
cp .env.example .env

# 2. Start the dev containers (Postgres on 127.0.0.1:5432, Redis on 6379)
npm run dev:bootstrap

# 3. Install dependencies in the API workspace
cd stellar-payment-platform
npm ci

# 4. Apply all pending migrations
npm run prisma:deploy        # runs: prisma migrate deploy

# Or, to apply and also generate a new migration from schema changes:
npm run prisma:migrate       # runs: prisma migrate dev
```

The `DATABASE_URL` and `DIRECT_DATABASE_URL` defaults in `.env.example` point to the local container (`postgresql://stellar:stellar@127.0.0.1:5432/stellar_tags_dev`). Do not change these to point at a non-local host; `dev:bootstrap` refuses to start if the target is not local.

Alternatively, start the API workspace using `startup.sh`, which runs the full migration sequence (advisory-lock runner, then `prisma migrate status`) before starting the server:

```sh
cd stellar-payment-platform
MIGRATION_POLICY=strict ./startup.sh
```

### 3.3 Resetting the local database

> **Warning: destructive. This wipes all local dev data. Never run against staging or production.**

To start from a clean database:

```sh
# Stop the dev stack and remove the named volume
docker compose --profile dev down -v

# Restart and re-migrate
npm run dev:bootstrap        # from the repository root
cd stellar-payment-platform
npm run prisma:deploy
npm run db:seed              # optional: re-seed development data
```

The `postgres_dev_data` named volume is what persists data across restarts. Removing it (`down -v`) is the only reliable way to get a clean slate.

To reset only the Prisma migration state without destroying the volume, use:

```sh
cd stellar-payment-platform
./node_modules/.bin/prisma migrate reset   # interactive: wipes schema and re-runs all migrations
```

> **Warning:** `prisma migrate reset` drops and recreates the entire database schema. It is safe locally but must never be run against a shared or production database.

### 3.4 Verifying migration success

After running migrations, check the applied state:

```sh
cd stellar-payment-platform
./node_modules/.bin/prisma migrate status
```

A fully applied database shows each migration as `Applied`. A pending migration shows `Not applied`. A failed migration shows `Failed`.

To inspect the applied migrations table directly:

```sql
SELECT migration_name, started_at, finished_at, applied_steps_count
FROM _prisma_migrations
ORDER BY started_at;
```

A row with a non-null `finished_at` and zero `rolled_back_at` is applied. A row with `rolled_back_at` set was rolled back. A row with no `finished_at` and no `rolled_back_at` is in a failed or in-progress state.

---

## 4. Running migrations in CI and staging

### 4.1 How the `deploy-testnet` workflow handles migrations

The `deploy-testnet` workflow (`.github/workflows/deploy-testnet.yml`) is gated by the `testnet` GitHub environment and requires a manual approval from a required reviewer before any deploy steps execute.

After the approval, the deployment starts the application container. The container entrypoint is `stellar-payment-platform/startup.sh`, which:

1. Waits for the database to accept connections (bounded by `DB_WAIT_TIMEOUT`, default 60 s).
2. Resolves any known duplicate migration state (see the `migrate resolve --applied` call in `startup.sh` for the `soft_deletes` migration).
3. Runs `node src/migrationRunner.js`, which acquires a PostgreSQL advisory lock (key `388001`) before invoking `prisma migrate deploy`. This serializes migrations across replicas so only one instance applies them while others wait.
4. Runs `prisma migrate status` to verify the schema is up to date.
5. If `MIGRATION_POLICY=strict`, exits non-zero on any drift detected in step 4.
6. Starts the application with `npm start`.

The advisory lock is bounded by `MIGRATION_LOCK_TIMEOUT_MS` (default 120 000 ms). If a replica cannot acquire the lock within this window, it exits with a `MIGRATION_LOCK_TIMEOUT` error and the container fails its health check. This is intentional: it surfaces the problem rather than allowing two replicas to run conflicting DDL.

### 4.2 `MIGRATION_POLICY=strict`

`MIGRATION_POLICY=strict` is set in `render.yaml` for the production `stellar-tags-api` service:

```yaml
- key: MIGRATION_POLICY
  value: strict
```

What it does: after `prisma migrate deploy` completes, `startup.sh` runs `prisma migrate status`. If the status check exits non-zero (meaning there are pending or failed migrations), the script exits with the same code instead of proceeding to `npm start`. The container never binds its port, the health check at `/health/ready` never returns 200, and Render keeps the previous instance serving traffic.

This ensures that a pending migration is a deployment blocker, not a silent runtime issue. The deployment fails fast rather than serving traffic against an out-of-sync schema.

> **Warning:** Do not change `MIGRATION_POLICY` to `warn` for a production deploy without explicit approval. `warn` mode allows the application to start against an out-of-sync schema and logs a warning, but it does not block traffic. The risk is application code running against a schema it was not tested against.

### 4.3 When a migration fails mid-deploy

When `prisma migrate deploy` exits non-zero (or the migration runner times out):

1. The container exits before binding a port.
2. The health check at `/health/ready` never succeeds.
3. Render (or the orchestrator) keeps the previous instance alive and reports the deployment as failed.
4. The failed migration is recorded in `_prisma_migrations` with no `finished_at` and no `rolled_back_at`.

**The application does not start against a partially migrated schema.** This is by design.

> **Never rerun a failed migration without reading its state first.** Check `_prisma_migrations` to understand what was and was not applied before deciding how to proceed. See [Section 5a](#5a-migration-failed-before-any-rows-changed-ddl-error) and [Section 5b](#5b-migration-partially-applied-data-corruption-risk) for recovery steps.

---

## 5. Recovery procedures

### 5a. Migration failed before any rows changed (DDL error)

This is the safest failure: the migration file ran but the DDL statement was rejected (syntax error, name collision, permission error) before any rows were modified.

1. **Identify the failed migration** from the error log or from the migrations table:

   ```sql
   SELECT migration_name, logs
   FROM _prisma_migrations
   WHERE finished_at IS NULL AND rolled_back_at IS NULL
   ORDER BY started_at DESC
   LIMIT 1;
   ```

2. **Inspect the migration file** at `stellar-payment-platform/prisma/migrations/<name>/migration.sql` for the error. Common causes: a table or index that already exists, a column that does not exist, a constraint name collision.

3. **Mark the migration as rolled back** so Prisma will re-attempt it after you fix the file:

   ```sql
   UPDATE _prisma_migrations
   SET rolled_back_at = NOW()
   WHERE migration_name = '<exact_migration_name>'
     AND finished_at IS NULL;
   ```

   Alternatively, use the Prisma CLI:

   ```sh
   cd stellar-payment-platform
   ./node_modules/.bin/prisma migrate resolve --rolled-back <migration_name>
   ```

4. **Fix the migration file.** Since no rows were modified, the fix is a correction to the SQL. If the migration was already pushed to a shared branch, do not edit the file in place — create a new migration that corrects the state.

5. **Re-deploy.** The next `prisma migrate deploy` will re-attempt the migration (or the corrective migration).

### 5b. Migration partially applied (data corruption risk)

A migration that began modifying rows and then failed partway through leaves the database in an indeterminate state. PostgreSQL wraps DDL in transactions by default, but if the migration file disabled transactions (for a `CONCURRENTLY` index) or if the process was killed mid-transaction, partial changes may persist.

> **Stop the application before proceeding. Do not start new instances against this database.**

1. **Stop all application replicas** to prevent reads or writes from code that assumes either the old or the new schema.

2. **Inspect the affected tables:**

   ```sql
   -- Check for the column or index that the migration was adding
   SELECT column_name, data_type, is_nullable
   FROM information_schema.columns
   WHERE table_name = '<affected_table>';

   SELECT indexname, indexdef
   FROM pg_indexes
   WHERE tablename = '<affected_table>';
   ```

3. **If the change was additive** (new column, new index, new table) and the rollback risk is low:

   - Manually drop the partially created object:

     ```sql
     -- Example: drop a partially created column
     ALTER TABLE "<table>" DROP COLUMN IF EXISTS "<column>";

     -- Example: drop a partially created index
     DROP INDEX IF EXISTS "<index_name>";
     ```

   - Mark the migration as rolled back (see [Section 5a step 3](#5a-migration-failed-before-any-rows-changed-ddl-error)).
   - Fix the migration file and re-deploy.

4. **If the change was destructive** (column drop, data move, table rename):

   > **Warning:** Restoring from backup is the safest path. Do not attempt to reconstruct lost data manually.

   - Confirm you have a current backup before touching the database.
   - Restore from the most recent pre-migration backup.
   - Assess data loss: compare the backup timestamp against the first failed write to determine the exposure window.
   - After restoration, mark the migration as rolled back and fix the migration file before re-deploying.

5. **Never "fix forward"** (apply a corrective migration on top of a partially applied one) without first confirming a backup exists and without documenting the corrective action in the migration header comment.

### 5c. `MIGRATION_POLICY=strict` blocked the deploy

The deploy failed because `prisma migrate status` detected that a migration in `_prisma_migrations` was not applied (it appears as pending or failed). The application did not start.

1. **Confirm the migration file is present and valid:**

   ```sh
   ls stellar-payment-platform/prisma/migrations/
   cd stellar-payment-platform
   ./node_modules/.bin/prisma migrate status
   ```

   The status output names the pending migration. Confirm the file exists and that its checksum has not been modified.

2. **Run the migration manually** against the target database using the documented admin command:

   ```sh
   # From inside the stellar-payment-platform/ workspace, with DATABASE_URL
   # pointing at the target database (staging or production):
   ./node_modules/.bin/prisma migrate deploy
   ```

   This runs only the pending migrations, skipping already-applied ones.

3. **Re-trigger the deploy** after the migration succeeds. The next startup will pass the `prisma migrate status` check and start normally.

4. **If the migration is intentionally not yet applied** (for example, it is gated behind a feature flag and not ready for the current release):

   - Do not ship the migration file in the same release as the `MIGRATION_POLICY=strict` environment. The file must not be present in `prisma/migrations/` on a branch that is being deployed until it is intended to run.
   - If the file was included accidentally, remove it from the migration directory and redeploy.
   - If you must temporarily allow a pending migration to not block the deploy, change `MIGRATION_POLICY` to `warn` with explicit approval from the release owner, documented in the deployment record. Restore `strict` as soon as the migration is applied.

### 5d. Partition management failures

Failures in `buildCreatePartitionSql` or `buildDropPartitionSql` are runtime errors, not migration failures. They surface as application errors when the partition management job runs.

**When `buildCreatePartitionSql` fails:**

1. **Check the date argument** passed to the function. A `RangeError: invalid date for partition bounds` means the caller passed `NaN`, `null`, or an unparseable string. Fix the caller.

2. **Check for a naming collision.** The generated partition name follows the pattern `<parent>_YYYY_MM`. If a table with that name already exists but is not a partition of the parent, the `CREATE TABLE IF NOT EXISTS` will silently succeed without creating a partition, and inserts may fail. Query:

   ```sql
   SELECT tablename, tableowner
   FROM pg_tables
   WHERE tablename = '<parent>_YYYY_MM';

   SELECT inhparent::regclass, inhrelid::regclass
   FROM pg_inherits
   WHERE inhparent = '<parent>'::regclass;
   ```

3. **Run the SQL manually in a transaction** to confirm it succeeds before restarting the application:

   ```sql
   BEGIN;
   -- Paste the output of buildCreatePartitionSql here
   CREATE TABLE IF NOT EXISTS activity_logs_2026_09
     PARTITION OF activity_logs
     FOR VALUES FROM ('2026-09-01T00:00:00.000Z') TO ('2026-10-01T00:00:00.000Z');
   COMMIT;
   ```

4. **Verify the parent table still accepts inserts:**

   ```sql
   -- Insert a test row and roll back
   BEGIN;
   INSERT INTO activity_logs (id, user_id, action, created_at)
   VALUES (gen_random_uuid(), 'test-user', 'test', NOW());
   ROLLBACK;
   ```

**When `buildDropPartitionSql` fails:**

1. `buildDropPartitionSql` returns `null` (not an error) when the partition is still within the retention window. A `null` return means the caller should skip the drop — this is not a failure.

2. A `RangeError: invalid retention cutoff` means the `options.cutoff` value is not a valid date. Fix the caller.

3. If the `DETACH PARTITION` or `DROP TABLE` statement itself fails (for example, the partition does not exist), confirm the partition name matches what is in `pg_inherits`:

   ```sql
   SELECT inhrelid::regclass
   FROM pg_inherits
   WHERE inhparent = 'activity_logs'::regclass
   ORDER BY inhrelid::regclass::text;
   ```

---

## 6. Drift detection

`.env.example` is the canonical baseline for environment configuration drift detection. The drift tool compares the keys declared in this file against each deploy target's effective configuration. The `.env.example` file documents the invocation:

```sh
# From the repository root (see .env.example for the full usage):
npm run env:drift -- --target <path-to-target-env-file>
npm run env:drift -- --target <path> --baseline .env.example --json
```

> **Note:** The `env:drift` script is documented in `.env.example` and `docs/environment-variables.md`. Confirm it is present in the root `package.json` before running it; if it is absent, follow the instructions in those files to invoke the drift checker directly.

**When you add a new migration-related environment variable** (for example, `MIGRATION_LOCK_TIMEOUT_MS`, `MIGRATION_TIMEOUT_MS`, `DB_WAIT_TIMEOUT`):

1. Add the key with a local-only default to `.env.example`.
2. Add the documentation comment describing the variable's purpose and accepted values.
3. Update every deploy target (staging, production, `render.yaml`, the CI environment) to supply the new variable **in the same rollout**.
4. Run the drift checker against each target to confirm there is no drift before the deploy.

The drift tool treats any key matching `SECRET`, `PASSWORD`, `TOKEN`, `KEY`, `CREDENTIAL`, `PRIVATE`, or `*_URL` with embedded credentials as a secret. Secret keys are compared only by presence and non-emptiness; their values are never printed or logged. The output is safe to include in tickets and CI logs.

Exit codes: `0` = no drift, `1` = drift detected, `2` = invalid invocation.

---

## 7. Backward compatibility and rollout

### Zero-downtime migrations

A rolling deploy replaces instances one at a time. During the transition, the previous version and the new version of the application code run simultaneously against the same database. For a migration to be zero-downtime safe, the following must hold for the entire transition period:

- **Old code can read the new schema.** New nullable columns are ignored by old code. New tables that old code does not query are invisible to it.
- **New code can read the old schema.** If new code requires a new column, the column must already exist (from a previous deploy) before the code that reads it is deployed. This is the expand-before-contract rule.
- **Neither version breaks on the other's writes.** A new column written by the new code must not cause a constraint violation when old code reads or updates the same row.

If a migration violates any of these conditions, it is not zero-downtime safe and requires a maintenance window.

### Canary deploys

The `stellar-tags-api` service uses a canary rollout policy (configured in `render.yaml`): a new revision initially receives 10% of traffic (`CANARY_TRAFFIC_PERCENT=10`) and is evaluated over a 5-minute window (`CANARY_EVALUATION_WINDOW_MS=300000`) before full promotion.

During the canary window, the canary revision and the stable revision run simultaneously against the same database. The schema must satisfy the backward-compatibility requirements above for both versions at once. Specifically:

- Do not ship a migration that drops a column used by the stable revision while a canary is active.
- Do not ship a migration that makes a previously optional column required while the stable revision may write rows without that column.
- If `CANARY_AUTO_ROLLBACK=true` triggers a rollback during the canary window, the stable revision takes all traffic again. The database schema at that point must be fully compatible with the stable version — this rules out any contraction-phase migration in the same release as a canary deploy.

A safe rule of thumb: deploy schema expansions (additive migrations) separately from schema contractions (column drops, constraint tightening), with at least one full canary evaluation cycle between them.
