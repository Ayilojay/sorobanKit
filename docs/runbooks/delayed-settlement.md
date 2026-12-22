# Delayed Settlement Runbook

## Purpose

This runbook covers the operational handling of delayed settlement events and the
CI test sharding used to keep the slow settlement test suites predictable.

## SLO burn alerts

Settlement SLO burn alerts are wired to this runbook so that on-call responders
have an actionable path when a burn-rate alert fires. Each burn alert carries a
`runbook_url` annotation pointing at this document, plus a `runbook` label
identifying the owning runbook.

### Alert routing

- **Fast burn** (high burn rate over a short window): page the on-call
  responder immediately; the alert annotation links directly to this runbook.
- **Slow burn** (lower burn rate over a long window): open a ticket for the
  owning team; the same runbook link is attached.
- Every burn alert includes the `runbook_url` annotation and `runbook` label so
  responders can reach the recovery steps without searching.

### Success path

1. A burn-rate alert fires and routes to the on-call responder or ticket queue.
2. The responder follows the `runbook_url` annotation to this runbook.
3. The responder works through the delayed settlement recovery steps below.

### Boundary conditions

- **Missing runbook link**: an alert without a `runbook_url` annotation is
  treated as a configuration error and fails visibly in alert validation rather
  than routing silently.
- **Unknown runbook label**: a `runbook` label that does not map to a known
  runbook is rejected during validation.
- **Duplicate alerts**: repeated burn alerts for the same SLO are deduplicated
  by the alerting layer; the runbook link is preserved on the surviving alert.

### Failure and recovery behavior

Alert configuration validation fails visibly (non-zero exit with an actionable
message) when:

- a burn alert is missing its `runbook_url` annotation or `runbook` label;
- the referenced runbook does not exist;
- the alert rule is malformed.

Error messages include only the offending alert name or field and the reason.
They never include credentials, signing material, private payloads, or account
data. To recover, correct the alert rule or runbook reference and re-apply the
monitoring configuration; no partial alert configuration is published on
failure.

## Duration-aware test sharding

Slow settlement test suites are sharded using measured duration data so that
builds stay balanced and predictable.

### Inputs

- A duration manifest (JSON) mapping each test suite to its measured runtime in
  seconds, e.g. `{"settlement-e2e": 420, "settlement-retry": 95}`.
- The number of shards requested by the CI job.

### Success path

1. The sharder reads the duration manifest and the requested shard count.
2. Suites are assigned to shards using a longest-processing-time-first (LPT)
   greedy pass: suites are sorted by descending duration and each is placed on
   the currently lightest shard.
3. Each shard receives a balanced subset of suites and the resulting assignment
   is emitted for the CI matrix.

### Boundary conditions

- **Empty suite list**: produces the requested number of empty shards without
  error; CI treats an empty shard as a no-op.
- **Missing durations**: a suite without a measured duration is treated as an
  invalid input and fails visibly (see below) rather than being silently
  dropped or assigned a zero duration.
- **Uneven durations**: a single suite longer than the average shard load is
  placed alone on its shard; remaining suites are balanced across the rest.
- **More shards than suites**: extra shards are emitted empty.

### Failure and recovery behavior

The sharder fails visibly (non-zero exit with an actionable message) when:

- the duration manifest is missing, unreadable, or not valid JSON;
- any suite duration is missing, non-numeric, negative, or zero;
- the requested shard count is not a positive integer.

Error messages include only the offending suite name or field and the reason.
They never include credentials, signing material, private payloads, or account
data. To recover, correct the duration manifest or shard count and re-run the
CI job; no partial shard assignment is published on failure.

### Assumptions for operators

- Duration data is refreshed from recent successful runs; stale data only
  affects balance, not correctness.
- Shard assignment is deterministic for a given manifest and shard count.
