# Project

## Configuration validation troubleshooting

This guide documents how configuration validation works today, what a healthy configuration looks like, and how to diagnose and recover from validation failures. It reflects the current implementation; if you change validation behavior, update this guide in the same change so it stays the single source of truth.

### How validation runs

Configuration is validated at startup (and, where the runtime supports it, on reload) before the service begins serving traffic. Validation checks required keys, value types, and cross-field constraints, and fails fast with an actionable error instead of starting in a partially configured state. Validation runs against the same schema used by the runtime, so a configuration that passes validation is the configuration the service will actually use.

### Expected success path

1. Provide configuration via the documented source (environment variables, config file, or secret store) using the keys and types described in the configuration reference.
2. Start the service. Validation succeeds and the service logs a startup confirmation without echoing configuration values.
3. If reload is supported, apply changes and confirm the reload succeeds before relying on the new values.

### Boundary conditions

- **Missing optional values**: optional keys fall back to documented defaults; validation should not fail for omitted optional keys.
- **Empty vs. unset**: an explicitly empty value is treated as provided and must satisfy the key's type/format rules; unset values use defaults.
- **Environment overrides**: environment-specific sources (e.g. local `.env`, container env, production secret store) take precedence in the documented order. Confirm which source won when debugging.
- **Reloads**: a failed reload must leave the previously valid configuration active; the service should keep running on the last known-good configuration.

### Invalid-input failures

When validation fails, the error identifies the offending key and the reason (missing, wrong type, out-of-range, or failed cross-field constraint) without printing the value. Typical causes:

- A required key is absent in the active environment.
- A value has the wrong type or format (e.g. a number supplied as a string, or a malformed URL).
- Cross-field constraints are violated (e.g. a feature enabled without its required companion setting).
- A stale or partial config file overrides a correct environment value.

### Recovery behavior

1. Read the validation error to identify the key and constraint that failed.
2. Correct the value in the source that actually won (see environment overrides above).
3. Restart the service, or trigger a reload if supported, and confirm the startup/reload confirmation log.
4. If a reload failed, the service remains on the last known-good configuration; fix the input and reload again.

### Environment-specific behavior and assumptions

- **Local development**: configuration is typically loaded from a local file or `.env`; defaults are tuned for local use and are not safe for production.
- **Production**: configuration is expected from the environment or a secret store; defaults for security-sensitive settings must be overridden explicitly.
- **Clients and integrators**: validation failures are surfaced as startup errors (or reload errors) rather than partial availability, so clients should not observe a service running with invalid configuration.

### Diagnostics and sensitive data

Validation errors and logs must be actionable but must never expose credentials, signing material, private payloads, or sensitive account data. Errors report the key name and failure reason only — never the value. When sharing diagnostics, redact any configuration values before pasting logs into issues or support channels.
