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

## Production Dashboard Security Headers (#592)

After every production dashboard deploy, verify the live response headers
before declaring the release healthy. Run the check against the production
dashboard URL (no credentials are required or sent):

```sh
curl -sS -D - -o /dev/null "$PRODUCTION_DASHBOARD_URL" \
  | grep -iE '^(strict-transport-security|x-content-type-options|x-frame-options|content-security-policy|referrer-policy|permissions-policy):'
```

- [ ] **Success path:** the response includes all required headers with
      acceptable values:
      - `Strict-Transport-Security` with `max-age` ≥ 31536000 and `includeSubDomains`
      - `X-Content-Type-Options: nosniff`
      - `X-Frame-Options: DENY` (or a `frame-ancestors` directive in CSP)
      - `Content-Security-Policy` present and not containing `unsafe-eval`
      - `Referrer-Policy` set to a restrictive value (e.g. `strict-origin-when-cross-origin`)
      - `Permissions-Policy` present
- [ ] **Redirects:** follow redirects (`curl -sSL`) and verify the headers are
      present on the final `200` response, not only on the `301`/`302` hop.
- [ ] **Missing or weak headers fail visibly:** if any required header is
      missing, malformed, or weaker than the values above, treat the deploy as
      failed — do not mark the release healthy. Record which header failed and
      the observed value (headers only; never paste cookies, tokens, or response
      bodies) and escalate to the release owner.
- [ ] **Recovery:** if verification fails, roll back to the last known-good
      digest (see *Build Once, Promote by Digest*) or fix the header
      configuration and redeploy, then re-run the verification above until it
      passes.

> Diagnostics from this check must contain only header names and values. Do
> not include request cookies, authorization headers, or response payloads in
> tickets, logs, or incident reports.
