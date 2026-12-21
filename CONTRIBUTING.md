# Contributing

Thanks for your interest in contributing! This document covers the basics of
setting up the project, running checks, and the expectations we have for pull
requests.

## Getting started

1. Fork the repository and create a topic branch from `main`.
2. Install dependencies with your package manager of choice.
3. Make your change, keeping the diff focused on the issue you are solving.

### One-command local bootstrap

For a reproducible local environment, use the supported bootstrap command
instead of wiring services up by hand:

```sh
./scripts/bootstrap.sh
```

The bootstrap path:

- **Validates tool versions.** It checks that the required toolchain
  (package manager, runtime, and database client) is installed and meets the
  minimum versions. If a prerequisite is missing or too old, it exits with an
  actionable message naming the tool, the version found, and the version
  required.
- **Starts isolated services.** It brings up local-only services (database and
  supporting dependencies) in an isolated namespace so they do not collide
  with other local projects.
- **Applies migrations.** It runs the pending database migrations against the
  local database.
- **Reports readiness.** On success it prints a readiness summary listing each
  service and its status, so you can confirm the environment is usable before
  running tests.

The bootstrap refuses to run against production resources. It only targets the
local, isolated configuration; if it detects a production endpoint it stops
without making changes. Re-running the command is safe and idempotent.

If bootstrap fails, read the reported prerequisite or service error, fix the
underlying cause, and re-run. Do not work around a failed prerequisite check by
pointing the bootstrap at shared or production resources.

## Security and operations references

Before changing wallet signing, admin actions, webhooks, persistence, RPC, or
contract governance, review the published threat model. It documents the
assets, trust boundaries, attacker capabilities, mitigations, and owners for
each of those areas.

If you are changing payment or infrastructure behavior, also review the
incident runbooks. They describe safe procedures for delayed settlement,
webhook backlog, database failover, and contract pause events, including
diagnostics, escalation, rollback, dashboard links, and tested commands. Keep
the runbooks up to date when your change affects those procedures.

## Running checks

Before opening a pull request, run the focused workspace tests and the
applicable build, lint, typecheck, migration, or contract checks. Report the
exact commands you ran and their results in the pull request description.

## CI hardening policies

Our production workflows follow a few hardening rules. Keep them in mind when
you touch anything under `.github/workflows/`.

### Pinned GitHub Actions

- **Every external action must be pinned to a reviewed, full 40-character
  commit SHA.** Tags and branches are mutable and are not accepted.
- Add a readable version comment on the same line so reviewers can tell which
  release the SHA corresponds to, for example:

  ```yaml
  - uses: actions/checkout@<40-char-sha> # v4.1.7
  ```

- **Manual bump procedure:** resolve the release tag to its commit SHA (for
  example with `git ls-remote --tags <repo-url> <tag>` or the GitHub UI),
  review the diff between the old and new SHA, update both the SHA and the
  `# vX.Y.Z` comment, and run the pinning check locally before pushing.
- **Dependabot update flow:** Dependabot opens pull requests that bump the
  pinned SHA and the version comment together. Review the upstream changelog
  and diff, then let CI run the pinning check before merging. Do not merge a
  Dependabot PR that drops the SHA pin or the version comment.

### Workflow concurrency

- Concurrency groups are scoped by **workflow and ref** (for example
  `${{ github.workflow }}-${{ github.ref }}`) so that runs for different
  workflows or branches never block each other.
- **Validation workflows** (tests, lint, typecheck, contract checks) set
  `cancel-in-progress: true` so a new push to a pull request cancels obsolete
  runs.
- **Deploy and release workflows** set `cancel-in-progress: false` so an
  in-flight deployment or release is never interrupted.

### Lockfile-reproducible installs

- Dependency installation in CI must be reproducible from the committed
  lockfiles. Use `npm ci` in each Node workspace rather than `npm install`.
- The root, `stellar-payment-platform`, and `payment-dashboard` workspaces are
  verified independently, each against its own lockfile.
- Avoid `--legacy-peer-deps` and similar flags. If a workspace genuinely
  requires one, document the flag and its rationale in this section and in the
  workflow step that uses it.

### Pinned base image digests

Container builds are reproducible: base images are pinned by digest and build
inputs are pinned, and build-only stages are separated from the runtime stage.

- **Pin by digest, not tag.** Every `FROM` in a Dockerfile must reference an
  image by its immutable `@sha256:...` digest. Tags are mutable and are not
  accepted. Keep a readable `# <image>:<tag>` comment on the same line.
- **Reviewed digest updates.** Base image digests are updated through a
  reviewed pull request (Dependabot opens these, or you can open one by hand).
  Resolve the tag to its digest, review the upstream changelog and diff, update
  the digest and the tag comment together, and let CI run the digest-pinning
  check before merging. Do not merge a PR that drops the digest pin or the tag
  comment.
- **No build-only tools or credentials in released images.** Build stages may
  install compilers, package managers, and other build-only tooling, but the
  runtime stage must not contain them. Never bake credentials, tokens, or
  `.npmrc`/`.netrc` files into an image. The image-content check fails the
  build if build-only tools or credentials are detected in the released image.

### Build provenance and image signing

Release artifacts (backend, dashboard, and contract artifacts) are attested and
container images are signed in CI. Both use short-lived workload identity; no
long-lived repository signing keys are stored.

- **Provenance.** CI publishes build provenance that binds the source commit,
  the workflow identity that produced the artifact, the toolchain versions, and
  the artifact digest. Verification fails if the artifact digest does not match
  the attested digest.
- **Image signing.** Container images are signed by immutable digest using
  workload identity. Deployment verifies the signature before rollout; an
  unsigned or mismatched image is rejected.
- **Recovery when signing is unavailable.** If the signing identity is
  unavailable, do not bypass verification. Halt the release, record the
  incident, and re-run the signing workflow once identity is restored. Never
  deploy an unverified image as a workaround.

### Canary rollout for backend changes

Backend deployments roll out through a canary before full promotion.

- **Traffic and window.** A small canary slice receives traffic first and is
  evaluated over a defined window before promotion.
- **Gates.** Promotion halts and rolls back automatically when user-visible
  latency or error thresholds are breached during the evaluation window.
- **Manual override.** A manual override to promote or roll back is audited,
  recording who acted, when, and why. Use it only for incidents, and note the
  reason in the pull request or incident record.

### Running the CI checks locally

The CI hardening checks are available as scripts and can be run before
pushing:

- Run the action-pinning check to confirm every external action uses a
  40-character SHA with a version comment.
- Run the workflow concurrency check to confirm validation workflows cancel
  superseded runs and deploy/release workflows do not.
- Run the lockfile check to confirm each workspace installs with `npm ci` and
  that the lockfiles are committed and in sync.
- Run the base-image digest check to confirm every `FROM` is pinned by digest
  with a tag comment.
- Run the image-content check to confirm released images contain no build-only
  tools or credentials.
- Run the provenance and signature verification checks against a built
  artifact or image to confirm the digest matches and the signature verifies.
- Run the required-checks validation to confirm every branch-protection
  required status check matches an actual workflow and job name.

See the script headers and the workflow files for the exact commands and any
workspace-specific flags.

### Branch-protection required checks

Branch protection on `main` requires a list of status checks to pass before a
pull request can merge. Each required check must correspond to a real workflow
and job: the check name is the workflow name combined with the job name (for
example `CI / test`). If a required check does not match any workflow or job,
the branch can never become mergeable, because the expected check never
reports.

- **Names must match exactly.** The required-check list is compared against the
  workflow and job names defined under `.github/workflows/`. Renaming a
  workflow or job without updating the required-check list leaves a stale
  entry that blocks every pull request.
- **Run the check locally.** Run the required-checks validation script before
  pushing any change that touches `.github/workflows/` or the branch-protection
  configuration. It reports each required check that has no matching workflow
  and job, naming the missing check so you can fix it. See the script header
  for the exact command and any flags.
- **Updating the required-check list.** When you rename, add, or remove a
  workflow or job, update the branch-protection required-check list in the same
  pull request so the two stay in sync. Do not remove a required check to work
  around a failing job; fix the job or update the list deliberately and explain
  the change in the pull request description.
- **Failure behavior.** The validation fails visibly when a required check has
  no matching workflow or job. Treat a failure as a blocker: resolve the
  mismatch rather than merging with a stale required check.

## Contract upgrades and ledger snapshots

Contract upgrades are validated by simulating candidate migrations against
representative ledger snapshots. When you change migration logic or the
supported state versions, keep the following in mind:

- **Supported state versions.** Snapshots are provided for each supported
  state version. Add or update a synthetic snapshot whenever a new state
  version becomes supported, and remove snapshots for versions that are no
  longer supported.
- **Reject unsupported layouts first.** Unsupported snapshot layouts and
  state versions must be rejected *before* any mutation is performed. Never
  apply a migration to a snapshot whose layout is not recognized.
- **Critical reads and invariants.** After applying a candidate migration,
  the simulation runs critical reads and invariant checks. If you add a new
  invariant, wire it into the simulation so regressions are caught.
- **Tests.** Focused automated tests should cover the success path, version
  boundaries, expected failures (including unsupported layouts), and
  recovery or concurrency behavior where relevant.

## Preview environments for pull requests

Pull requests can be provisioned with an isolated, ephemeral preview
environment containing the API and dashboard. Previews are meant for manual
verification and review; they are never connected to production.

- **Isolation.** Each preview gets its own database and synthetic seed data.
  Production credentials are never injected into a preview. Only the
  preview-only secrets described below are available to the workload.
- **Preview-only secrets.** Configure preview secrets under the preview
  environment scope (for example `PREVIEW_DATABASE_URL`,
  `PREVIEW_API_TOKEN`, and `PREVIEW_DASHBOARD_SESSION_SECRET`). These values
  must be distinct from production and must not grant access to production
  systems. Never reuse production credentials for a preview.
- **TTL policy.** Every preview is created with a time-to-live. When the TTL
  elapses the environment is torn down automatically, even if the pull
  request is still open. Re-run the preview workflow to provision a fresh
  environment.
- **Auditable cleanup.** Closing or merging a pull request triggers cleanup of
  the associated preview resources. Cleanup is recorded in an audit log that
  captures what was removed, when, and by which trigger (TTL expiry or PR
  closure). If you notice orphaned preview resources, report them in the
  issue so the audit trail can be reconciled.

## Pull requests
=======

- Keep changes scoped to the issue being addressed.
=======
- Update operational, API, contract, migration, or contributor documentation
  and generated artifacts where your change affects them.
- Describe the validation you performed, including exact commands and results.
- For changes touching admin permissions, step-up verification, or key
  rotation, run the focused workspace tests for those areas plus the
  applicable build, lint, typecheck, migration, and contract checks, and
  report each command with its result.

## Questions

If anything is unclear, open an issue and we will help out.
