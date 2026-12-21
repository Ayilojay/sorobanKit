# Deployment Checklist

## Docker Compose profiles

This repository ships Docker Compose profiles for local and CI use. Before
merging changes that touch `docker-compose*.yml`, `Dockerfile*`, or the CI
workflow, verify the following.

### Profiles

- [ ] `docker compose config` succeeds for every profile in use
      (e.g. `docker compose --profile <name> config`).
- [ ] Each profile starts cleanly from a cold state:
      `docker compose --profile <name> up -d --wait`.
- [ ] Services report healthy (or the profile's documented readiness check
      passes) before dependent services start.
- [ ] `docker compose --profile <name> down -v` tears the stack down cleanly
      with no orphaned containers or volumes.

### CI smoke test

- [ ] The CI workflow runs the compose smoke test for every supported profile
      on pull requests and on the default branch.
- [ ] The smoke test fails the job (non-zero exit) when a profile fails to
      configure, start, become ready, or shut down.
- [ ] On failure, the job prints `docker compose ps` and recent service logs
      so the failure is actionable.
- [ ] Logs and diagnostics never print secrets, credentials, tokens, or
      production data. Environment values are redacted or omitted.

### Container log retention

Every service in `docker-compose.yml` must bound its container logs so a
noisy or crashing service cannot fill the host disk. Retention is configured
per service via Docker's `json-file` logging driver options:

```yaml
services:
  api:
    logging:
      driver: json-file
      options:
        max-size: "10m"   # rotate once a log file reaches this size
        max-file: "3"     # keep at most this many rotated files
```

- [ ] Each service defines `logging.options.max-size` and
      `logging.options.max-file` (no service relies on unbounded logs).
- [ ] Values use Docker's size syntax (`k`, `m`, `g`) and positive integers;
      e.g. `max-size: "10m"`, `max-file: "3"`.
- [ ] Unsafe or invalid retention values (missing, zero, negative, or
      unparseable) fail visibly — `docker compose config` or the smoke test
      errors out instead of silently falling back to unbounded logs.
- [ ] Defaults are documented and reasonable for local/CI use; operators can
      raise or lower limits per service by editing that service's `logging`
      block (e.g. `max-size: "50m"`, `max-file: "5"` for verbose services).
- [ ] Retention changes preserve existing service behavior; no unrelated
      service configuration is altered.

### Boundary and failure cases

- [ ] Invalid or missing required environment variables fail fast with a
      clear, actionable error message (no secret values echoed).
- [ ] An unknown profile name fails with a clear error rather than silently
      starting the default stack.
- [ ] A service that exits unexpectedly causes the smoke test to fail and
      surfaces the failing service name.
- [ ] Retry/readiness waits are bounded so a hung service fails the job
      instead of blocking CI indefinitely.

### Compatibility

- [ ] Existing default (no-profile) behavior is preserved.
- [ ] Any new required environment variable is documented here and in the
      compose file, with a safe default where possible.

## Assumptions

- The CI runner has Docker and the Docker Compose plugin available.
- Profile names referenced above match those defined in the compose files;
  update this checklist when profiles are added or renamed.
- Log retention limits apply to the `json-file` driver; if a service switches
  to another driver, document its equivalent retention options here.
