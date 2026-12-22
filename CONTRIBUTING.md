# Contributing

Thanks for contributing. This document is the single source of truth for how we evolve public APIs, shared types, and contract interfaces, and for the compatibility guarantees we make to integrators and operators.

## Ground rules

- Keep changes scoped to the issue being solved. Avoid unrelated refactors in the same change.
- Preserve existing behavior unless the issue explicitly asks to change it.
- Do not commit secrets, tokens, signing material, or private payloads. Error messages and diagnostics must never expose credentials or sensitive account data.
- Add or update automated tests for the normal path plus relevant boundary, retry, invalid-input, and failure cases.
- Update directly affected documentation, API schemas, and operational guidance in the same change.

## API and contract compatibility policy

### What counts as a public contract

A public contract is any interface an external client, integrator, or operator depends on, including:

- Public HTTP endpoints: paths, methods, request/response shapes, status codes, and error payloads.
- Shared types and schemas (for example, the payment schema in `backend/src/schemas/paymentSchema.js`) that define request and response validation.
- Event and webhook payloads, including field names and their meaning.
- Configuration and environment variables that affect runtime behavior.

Internal modules, private helpers, and implementation details are not public contracts and may change freely.

### Compatibility expectations

- **Additive changes are preferred.** Adding optional fields, new endpoints, or new enum values that clients can safely ignore is backward compatible.
- **Breaking changes require a deprecation cycle.** Removing or renaming fields, tightening validation, changing status codes, or changing the meaning of an existing field is breaking. These changes must be announced, documented, and rolled out as described below.
- **Validation is part of the contract.** Loosening validation is generally safe; tightening it (for example, making an optional field required or narrowing an accepted format) is breaking for existing clients.
- **Error payloads are part of the contract.** Keep error shapes stable and actionable. Do not leak credentials, signing material, private payloads, or sensitive account data in error messages or diagnostics.

### Deprecation and rollout

1. **Announce.** Document the deprecation, the replacement, and the timeline in the relevant docs and changelog.
2. **Support both paths.** Keep the old behavior working alongside the new one for the deprecation window. Where practical, emit a deprecation warning in logs or response headers rather than failing requests.
3. **Migrate.** Update internal callers, tests, and documentation to the new path.
4. **Remove.** Remove the deprecated behavior only after the announced window has elapsed and integrators have had a chance to migrate.

For breaking changes, include a compatibility and rollout approach in the pull request description so reviewers and operators can assess impact.

### Environment-specific behavior

Some behavior depends on the environment (for example, local development, staging, and production). When behavior differs by environment:

- Document the difference and the assumptions that affect clients or operators.
- Keep contract shapes consistent across environments where possible; if they must differ, call it out explicitly.
- Do not rely on environment-specific defaults that silently change validation or error behavior.

## Local test setup by workspace

The canonical guide for reproducible local test setup is
[`docs/local-test-setup.md`](docs/local-test-setup.md). It documents, per
workspace, the exact commands to run tests, the environment variables each
workspace expects, and any environment-specific behavior (such as services that
are required locally but stubbed or unavailable in CI).

This section intentionally keeps only the one-command bootstrap summary above.
Do not duplicate per-workspace commands or environment variables here; update
`docs/local-test-setup.md` instead so there is a single source of truth.

For the per-workspace test commands and required environment variables, follow
[`docs/local-test-setup.md`](docs/local-test-setup.md) rather than copying
commands into this file.

## Security and operations references

## CI hardening policies

## Pull request checklist

- [ ] The change is limited to the issue scope and preserves unrelated behavior.
- [ ] Tests cover the normal case plus boundary, retry, invalid-input, and failure cases.
- [ ] Errors and diagnostics are actionable and do not expose sensitive data.
- [ ] Affected documentation, schemas, and operational guidance are updated.
- [ ] Any public contract change includes a compatibility and rollout approach.
- [ ] Relevant workspace checks pass.
- [ ] Run the required-checks validation to confirm every branch-protection required status check matches an actual workflow and job name.

See the script headers and the workflow files for the exact commands and any workspace-specific flags.

### Branch-protection required checks

Branch protection on `main` requires a list of status checks to pass before a pull request can merge. Each required check must correspond to a real workflow and job: the check name is the workflow name combined with the job name (for example `CI / test`). If a required check does not match any workflow or job, the branch can never become mergeable, because the expected check never reports.

- **Names must match exactly.** The required-check list is compared against the workflow and job names defined under `.github/workflows/`. Renaming a workflow or job without updating the required-check list leaves a stale entry that blocks every pull request.
- **Run the check locally.** Run the required-checks validation script before pushing any change that touches `.github/workflows/` or the branch-protection configuration. It reports each required check that has no matching workflow and job, naming the missing check so you can fix it. See the script header for the exact command and any flags.
- **Updating the required-check list.** When you rename, add, or remove a workflow or job, update the branch-protection required-check list in the same pull request so the two stay in sync. Do not remove a required check to work around a failing job; fix the job or update the list deliberately and explain the change in the pull request description.
- **Failure behavior.** The validation fails visibly when a required check has no matching workflow or job. Treat a failure as a blocker: resolve the mismatch rather than merging with a stale required check.
