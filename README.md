# Project

## Testing & Coverage

Each workspace produces its own coverage output and is uploaded as a separate CI artifact so coverage can be inspected per package:

| Workspace | Test command | Coverage output | CI artifact |
| --- | --- | --- | --- |
| `backend` | `npm test --workspace backend -- --coverage` | `backend/coverage/` | `coverage-backend` |
| `payment-dashboard` | `npm test --workspace payment-dashboard -- --coverage` | `payment-dashboard/coverage/` | `coverage-payment-dashboard` |
| `packages/types` | `npm test --workspace packages/types -- --coverage` | `packages/types/coverage/` | `coverage-packages-types` |
| `contracts` | `npm test --workspace contracts -- --coverage` | `contracts/coverage/` | `coverage-contracts` |

### CI behavior

- Coverage is published per workspace as distinct artifacts (never merged into a single artifact).
- A workspace that is expected to emit coverage but produces no coverage output fails the job visibly, so missing coverage is never silently ignored.
- Workspaces without a coverage step are skipped explicitly rather than failing.
- Coverage artifacts contain only test coverage reports; they must not include credentials, signing material, private payloads, or sensitive account data. Ensure test fixtures and environment files are excluded from coverage output.

### Local usage

Run the per-workspace test command above to generate coverage locally in the listed output directory.
