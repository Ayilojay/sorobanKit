# Deployment Checklist

Use this checklist for every deployment. Do not skip steps.

## Build Once, Promote by Digest

- [ ] Build the backend artifact exactly once per release and record its
      immutable image digest (`sha256:...`). The same digest must be promoted
      through staging and production; never rebuild per environment.
- [ ] Confirm all environment configuration (API URLs, network passphrase,
      contract IDs, secrets, feature flags) is supplied externally via
      environment variables / secrets and is **not** baked into the image.
      Changing an environment must not require a new build.
- [ ] Record the promoted digest in the release notes / deployment record so
      staging and production can be verified as byte-identical.

## Build Provenance

- [ ] Confirm the release workflow published a provenance attestation for the
      backend, dashboard, and contract artifacts, binding the source commit,
      workflow identity, toolchain versions, and artifact digest.
- [ ] Verify the attestation against the promoted digest before promotion:
      `gh attestation verify <artifact> --repo <owner>/<repo> --source-digest <commit>`
      (or the documented equivalent). The verification must succeed for the
      exact digest being promoted.
- [ ] **Digest mismatch fails validation:** if the attested digest does not
      match the promoted digest, or verification fails, stop the deployment.
      Do not promote, do not override, and open an incident to investigate the
      artifact.

## Image Signing

- [ ] Confirm the image digest was signed using workload identity (keyless /
      OIDC-based signing). No long-lived repository signing keys are used.
- [ ] Verify the signature at deploy time before rollout:
      `cosign verify <image>@sha256:<digest> --certificate-identity <workflow-identity> --certificate-oidc-issuer <issuer>`
      (or the documented equivalent). Deployment must be blocked if
      verification fails.
- [ ] Confirm the deploy pipeline enforces signature verification and cannot
      deploy an unsigned or unverifiable digest.

### Break-Glass: Signing Unavailable

- [ ] If the signing service / identity provider is unavailable, do **not**
      deploy an unverified image. Follow the documented break-glass procedure:
      escalate to the release owner, record the exception with justification
      and expiry, and re-verify the signature as soon as signing is restored.
- [ ] Confirm the break-glass exception is audited and time-boxed, and that
      normal signature verification is re-enabled immediately afterwards.

## Reproducible Build Checks

- [ ] Confirm all base images are pinned by digest (`FROM ...@sha256:...`) and
      build inputs (lockfiles, toolchain versions) are pinned.
- [ ] Confirm the build and runtime stages are separated, and the final image
      contains **no build-only tools** (compilers, package managers, dev
      dependencies) or credentials.
- [ ] Confirm reviewed base-image digest updates are automated and require
      review before merge.

## Pre-Deployment

- [ ] All changes merged to `main` and CI is green
- [ ] Version/tag decided and changelog updated
- [ ] Required secrets and environment variables are configured
- [ ] Confirm `MIGRATION_POLICY: strict` is set in `render.yaml` so production
      deploys fail fast on pending migrations instead of starting in `warn` mode
- [ ] Run the governance contract identity preflight against the candidate
      governance contract and confirm it reports the expected contract identity
      (address/version/interface) before any timelocked authority change is
      scheduled. A candidate whose interface handshake does not match the
      expected version must be rejected and must not be delegated to.
- [ ] Run the focused compatibility tests (contract interface handshake and
      API/webhook contract tests) against the candidate build and confirm they
      pass before promoting the release
- [ ] Confirm a threat-model review has been completed and recorded for any
      change touching payment settlement, webhook delivery, database failover,
      or contract pause/authority paths
- [ ] Review the incident runbooks in `docs/runbooks/` (delayed settlement,
      webhook backlog, database failover, contract pause) and confirm the
      on-call rotation has access to the linked dashboards and escalation
      contacts

## Testnet Deployment

- [ ] Push (or merge) to `main` to trigger the `deploy-testnet` workflow
- [ ] **Manual approval required:** the `deploy-testnet` workflow is gated by the
      `testnet` GitHub environment. A required reviewer must approve the run in
      the Actions UI before any deploy steps execute.
- [ ] Confirm the approval prompt appears and approve it (Actions → the running
      workflow → *Review deployments* → select `testnet` → *Approve and deploy*)
- [ ] Verify the deploy steps run only after approval
- [ ] Configure `TESTNET_API_URL` in **Settings → Secrets and variables → Actions** (or under the `testnet` environment secrets) pointing to the deployed testnet API base URL so the post-deploy `/health` verification step can confirm `200 OK` and `status: "up"`
- [ ] Smoke-test the integration environment after the deploy completes
- [ ] **Post-deploy smoke checks (#471):** run the testnet smoke checks against
      the deployed contract. They must verify the on-chain WASM hash, network,
      admin state, and read interface, and use bounded, non-duplicating test
      transactions. Publish the results keyed by the deployment ID.

> The `testnet` environment must exist in **Settings → Environments** with at
> least one required reviewer configured, and `TESTNET_API_URL` must be set as a
> required repository secret. Without them, the approval gate or post-deploy
> health check will fail.

## Preview Environments (Pull Requests)

Ephemeral preview environments are provisioned per pull request. Verify the
following before relying on a preview for review or QA:

- [ ] The preview API and dashboard are reachable at the URLs posted on the PR
- [ ] The preview uses **synthetic data only** — confirm no production data was
      copied or restored into the preview database
- [ ] The preview database is **isolated** (its own instance/schema) and cannot
      reach production databases or shared caches
- [ ] **No production credentials** are present in the preview environment;
      confirm the preview env only receives preview-scoped secrets
- [ ] A **TTL** is set on the preview environment and the expiry is visible in
      the PR comment / environment metadata
- [ ] Closing or merging the PR triggers **auditable cleanup** — confirm the
      cleanup run is recorded (logs/audit trail) and the resources are torn down

> Preview environments must never be promoted to production. If a preview
> appears to hold production credentials or data, tear it down immediately and
> rotate the affected secrets.

## Health Probes

The API exposes three probes with distinct semantics. Verify each behaves as
documented in the target environment:

- [ ] **Startup probe** — reports initialization completion only. It must not
      fail the process while startup is still in progress; slow startup must not
      be killed by the liveness probe.
- [ ] **Liveness probe** — reports process liveness only. A deadlocked process
      must fail liveness and be restarted; transient dependency outages must
      **not** fail liveness.
- [ ] **Readiness probe** — reports traffic readiness. Only dependencies that
      affect routing (e.g. the database required to serve requests) gate
      readiness; non-routing dependencies must not remove the instance from
      rotation.

- [ ] Confirm the orchestrator is configured to use the startup probe before
      liveness/readiness so slow boots are not restarted prematurely
- [ ] Confirm readiness failures remove the instance from traffic without
      restarting it, and liveness failures trigger a restart

## Dashboard Releases (Atomic Publish + Versioned Manifest)

Dashboard assets are published atomically: each release writes its assets to an
immutable, content-addressed directory and then swaps a single versioned
manifest pointer. Clients and the CDN must never observe a half-published
release.

- [ ] Confirm the dashboard build emits a **versioned manifest** (for example
      `manifest-<version>.json`) that maps every asset to its content hash, and
      that the manifest is written **after** all assets are uploaded.
- [ ] Confirm the publish step is atomic: the manifest pointer is swapped in a
      single operation (rename / pointer update), and a failed or interrupted
      upload leaves the previous manifest and assets serving unchanged.
- [ ] Confirm assets are served with immutable caching keyed by content hash,
      while the manifest pointer is served with a short cache lifetime so new
      releases are picked up promptly.
- [ ] Confirm the published manifest version and asset hashes are recorded in
      the deployment record so the live dashboard can be verified against the
      release.
- [ ] Confirm a re-run of the publish step for the same version is idempotent
      and does not overwrite a different, already-published version's assets.
- [ ] If the manifest swap fails or the manifest is missing/invalid, stop the
      deployment and keep the previous release serving; do not delete the
      previous release's assets until the new release has passed smoke checks.

## Dashboard Smoke Checks and Rollback

- [ ] After publishing a dashboard release, run the dashboard smoke checks
      against the deployed environment (manifest fetch, entry document load,
      and a hashed asset fetch). Smoke checks must be bounded and must not
      mutate user data.
- [ ] **Failed smoke checks trigger rollback:** if any smoke check fails, the
      deployment must automatically restore the previous manifest pointer and
      confirm the previous release is serving before the pipeline reports
      failure.
- [ ] Confirm the rollback is recorded in the deployment record / audit log
      with the failed check, the restored manifest version, and a timestamp.
- [ ] If automatic rollback itself fails, stop the pipeline, page the on-call
      operator, and follow the rollback runbook under `docs/runbooks/`; do not
      retry the publish blindly.
- [ ] Confirm smoke-check output and diagnostics never include credentials,
      tokens, or private payloads — only the failing check name, HTTP status,
      and the manifest version involved.

## Environment Configuration Drift Detection

- [ ] Before promoting a release, run the environment drift check across the
      deploy targets (staging and production) and confirm it reports **no
      drift** for required configuration keys (API URLs, network passphrase,
      contract IDs, feature flags, and the presence — never the value — of
      required secrets).
- [ ] Confirm the drift report lists only key names, target names, and whether
      a value is present/missing or differs; it must **never** print secret
      values, connection strings, or other sensitive configuration.
- [ ] Treat unexpected drift as a deployment blocker: reconcile the
      configuration through the documented configuration source of truth
      rather than editing targets by hand, then re-run the drift check.
- [ ] Confirm drift detection compares against the declared configuration
      source of truth (not a second hand-maintained list) so there is a single
      source of truth for expected values.
- [ ] Record the drift-check result (pass/fail and the list of drifted key
      names) in the deployment record.

## Migration Preflight Against Production-Like Schema Snapshots

- [ ] Generate a production-like schema snapshot before running migration
      preflight. Snapshots must be **schema-only** (no row data, no credentials,
      no production connection strings) and must be produced from a sanitized
      source or an approved schema export.
- [ ] Run the migration preflight against the snapshot and confirm it reports
      the expected plan with no destructive or blocking operations. Any
      destructive change (dropped columns/tables, type narrowing, missing
      backfill) must be explicitly reviewed and approved before deployment.
- [ ] Confirm the snapshot used for preflight is recorded (snapshot ID /
      checksum) in the deployment record so the preflight can be reproduced.
- [ ] If the snapshot cannot be generated or the preflight fails, stop the
      deployment; do not run migrations against production to "see what
      happens".
- [ ] Confirm preflight diagnostics reference object names and migration IDs
      only, and never echo connection strings, credentials, or sampled row data.

## Canary Rollout (Backend)

- [ ] Deploy the new backend digest to the canary slice first (documented
      traffic percentage) and hold the rest on the current stable digest.
- [ ] Observe the canary for the full evaluation window before promoting.
- [ ] Confirm user-visible indicators stay within policy thresholds (latency
      and error-rate thresholds as documented). If any threshold is breached,
      promotion must halt and the backend must roll back automatically to the
      previous stable digest.
- [ ] Any manual override of the canary gate must be recorded in the audit log
      with the operator, reason, and timestamp.
- [ ] Confirm the automatic rollback completed and the stable digest is serving
      all traffic before closing the deployment.

## Post-Deployment

- [ ] Verify the deployed version/commit and image digest match the intended
      release and the recorded deployment identity
- [ ] Confirm the post-deploy smoke-check results are published and keyed by
      the deployment ID, and that the on-chain WASM hash matches the release
      manifest
- [ ] Monitor logs and metrics for errors
- [ ] Notify the team that the deployment is complete
- [ ] If a rollback is required, follow the rollback procedure in the relevant
      runbook under `docs/runbooks/` rather than improvising steps

## Local Development Bootstrap

- [ ] For local verification, use the one-command bootstrap
      (`scripts/bootstrap.sh` or the documented `make bootstrap` target) instead
      of manual service setup. It validates tool versions, starts isolated
      services, applies migrations, and reports readiness, and fails with
      actionable prerequisite messages. It must never target production
      resources.
