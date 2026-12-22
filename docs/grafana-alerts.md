# Grafana Alerting: Stellar Tags Operational Alerts

This document explains how to import and configure the Stellar Tags operational alerts in Grafana:

- `StellarTagsDBPoolWaiting` — database connection pool saturation.
- `StellarTagsLedgerConfirmationLag` — submission-to-finality latency above the documented objective.
- `StellarTagsReconciliationBacklog` — oldest unreconciled intent age above the documented objective.
- `StellarTagsStatsQueryDeadlineExceeded` — reporting/stats queries hitting their request deadline.
- `StellarTagsWebhookDestinationThrottled` — webhook deliveries deferred because a destination hit its concurrency bound.
- `StellarTagsRateLimitDenialSpike` — sustained spike in rate-limit denials.
=======

## Operational Metrics and Alert Threshold Definitions

This section is the source of truth for the operational metrics emitted by the service and the thresholds the alerts above are derived from. Metric names, types and labels reflect the current implementation; thresholds are the documented objectives that operators and API integrators can rely on.

### Metrics

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `stellar_tags_db_pool_queries_waiting` | gauge | `component` | Number of queries currently waiting for a free connection from the database pool. |
| `stellar_tags_ledger_confirmation_seconds` | histogram | `network` | Submission-to-finality duration in seconds (intent submission to ledger finality). |
| `stellar_tags_reconciliation_oldest_unreconciled_seconds` | gauge | `network` | Age in seconds of the oldest intent that has not yet been reconciled. |

All metrics are exposed on the service's Prometheus scrape endpoint. Per-network series are distinguished by the `network` label only, whose value comes from configuration (not from request data). No metric label carries user identifiers; see **Label Hygiene** below.

### Alert thresholds

| Alert | Metric | Threshold | Duration (`for`) | Severity |
| --- | --- | --- | --- | --- |
| `StellarTagsDBPoolWaiting` | `stellar_tags_db_pool_queries_waiting` | `> 5` | `30s` | `warning` |
| `StellarTagsLedgerConfirmationLag` (warning) | `stellar_tags_ledger_confirmation_seconds` p95 | `> 30s` | `10m` | `warning` |
| `StellarTagsLedgerConfirmationLag` (critical) | `stellar_tags_ledger_confirmation_seconds` p99 | `> 60s` | `10m` | `critical` |
| `StellarTagsReconciliationBacklog` (warning) | `stellar_tags_reconciliation_oldest_unreconciled_seconds` | `> 300s` | `10m` | `warning` |
| `StellarTagsReconciliationBacklog` (critical) | `stellar_tags_reconciliation_oldest_unreconciled_seconds` | `> 600s` | `10m` | `critical` |

### Expected behavior

- **Success path:** under normal load the DB pool waiting gauge stays at or below `5`, p95 submission-to-finality stays at or below `30s` (p99 at or below `60s`) per network, and the oldest unreconciled intent stays at or below `300s` per network. No alert fires.
- **Boundary conditions:** a value exactly equal to a threshold does not fire; the condition is strictly greater than (`>`). The alert must remain above the threshold for the full `for` duration before firing, so brief spikes below the duration are ignored.
- **Failure / recovery:** when a threshold is exceeded for the configured duration the alert transitions to firing and is routed to the configured contact points. When the metric returns to at or below the threshold, the alert resolves automatically on the next evaluation; no manual intervention is required to clear it.

### Environment-specific behavior and assumptions

- **Per-network evaluation:** ledger confirmation and reconciliation alerts are evaluated per `network` label so a single degraded network does not mask a healthy one. The set of `network` values is bounded by configuration; adding a network requires no alert changes.
- **Evaluation interval:** Grafana-managed rules must use an evaluation interval shorter than the alert's `for` duration (e.g. `10s` for the `30s` DB pool alert, `1m` for the `10m` ledger and reconciliation alerts). Prometheus evaluates rules on its own `evaluation_interval`.
- **Threshold source of truth:** the canonical rule definitions live in [`docs/prometheus-alerts.yml`](./prometheus-alerts.yml). The thresholds in this document and in that file must be kept in sync; do not introduce a second, divergent set of thresholds.
- **Scrape availability:** alerts depend on the service being scraped. If the scrape target is down, these alerts will not fire; monitor scrape target health separately.

## Label Hygiene (applies to every alert)

Alert labels are used for routing, grouping and silencing, and they are frequently forwarded to third-party contact points. **Labels must never contain user identifiers** (account IDs, public keys, intent IDs, transaction hashes, request IDs, emails, IP addresses, or any other value that can be tied to a user). Only bounded, low-cardinality operational dimensions are allowed as labels, for example:

- `severity` (`warning`, `critical`)
- `component` (`database`, `ledger`, `reconciliation`)
- `network` (`mainnet`, `testnet`, `futurenet`, ...)

Per-network series are distinguished by the `network` label only; the network value comes from configuration, not from request data. Any value that varies per user or per intent (e.g. the specific intent that is oldest) belongs in **annotations** (description/summary), not in labels, and annotations must be reviewed before being routed externally. If you add a label, confirm it is drawn from a fixed, documented set of values.

## Actionable Runbooks for SLO Burn Alerts

Every SLO burn alert must link to an actionable runbook so responders can move from detection to mitigation without guessing. Runbook links are carried in the alert's `runbook_url` annotation (never in labels, to keep label cardinality bounded and avoid leaking operational detail to third-party contact points).

### Runbook mapping

| Alert | Severity | Runbook |
| --- | --- | --- |
| `StellarTagsDBPoolWaiting` | `warning` | [`docs/runbooks/db-pool-saturation.md`](./runbooks/db-pool-saturation.md) |
| `StellarTagsLedgerConfirmationLag` | `warning` | [`docs/runbooks/ledger-confirmation-lag.md`](./runbooks/ledger-confirmation-lag.md) |
| `StellarTagsLedgerConfirmationLag` | `critical` | [`docs/runbooks/ledger-confirmation-lag.md`](./runbooks/ledger-confirmation-lag.md) |
| `StellarTagsReconciliationBacklog` | `warning` | [`docs/runbooks/delayed-settlement.md`](./runbooks/delayed-settlement.md) |
| `StellarTagsReconciliationBacklog` | `critical` | [`docs/runbooks/delayed-settlement.md`](./runbooks/delayed-settlement.md) |

### Runbook annotation contract

- **Success path:** each firing alert includes a non-empty `runbook_url` annotation pointing at the mapped runbook above. The URL is a stable, repository-relative documentation path (or the deployed docs base URL) and contains no credentials, tokens, or query parameters carrying user data.
- **Boundary conditions:** the `runbook_url` annotation is present on both `warning` and `critical` variants of an alert; it is not required on resolved notifications, but must not be removed from the rule definition.
- **Failure / recovery:** if a runbook link is missing or unreachable, the alert still fires and routes normally — the runbook is guidance, not a gating condition. Responders should treat a missing runbook link as a documentation defect and fall back to the alert's `summary`/`description` annotations, which must remain self-contained enough to identify the affected component and network. When the underlying metric recovers, the alert resolves automatically as described above.

### Configuring runbook links

- **Prometheus rules:** add the `runbook_url` annotation to each alert in [`docs/prometheus-alerts.yml`](./prometheus-alerts.yml).
- **Grafana-managed rules:** add `runbook_url` under **Annotations** when creating the rule (see Option 2 below).
- **Contact points:** notification templates may surface `{{ .Annotations.runbook_url }}` in the message body. Do not copy the runbook URL into labels.

## Alert Overview

| Property | Value |
| --- | --- |
| Alert name | `StellarTagsDBPoolWaiting` |
| Metric | `stellar_tags_db_pool_queries_waiting` |
| Condition | `> 5` |
| Duration (`for`) | `30s` |
| Severity | `warning` |
| Summary | DB pool saturation: queries are waiting for a free connection |
| Runbook | [`docs/runbooks/db-pool-saturation.md`](./runbooks/db-pool-saturation.md) |

The metric `stellar_tags_db_pool_queries_waiting` is a gauge that tracks the number of queries currently waiting for a free connection from the database pool. A sustained value above `5` indicates pool saturation and imminent query timeouts.

## Option 1: Import the Prometheus Alerting Rule

The canonical rule definition lives in [`docs/prometheus-alerts.yml`](./prometheus-alerts.yml). If you run Prometheus with Grafana, load the rule file into Prometheus and let Grafana display the resulting alerts.

### 1. Load the rule into Prometheus

Add the rule file to your Prometheus configuration:

```yaml
# prometheus.yml
rule_files:
  - /etc/prometheus/rules/prometheus-alerts.yml
```

Copy `docs/prometheus-alerts.yml` to the path referenced above (e.g. `/etc/prometheus/rules/prometheus-alerts.yml`) and reload Prometheus:

```bash
curl -X POST http://localhost:9090/-/reload
```

Verify the rule is loaded under **Status → Rules** in the Prometheus UI.

### 2. Add Prometheus as a Grafana data source

1. In Grafana, go to **Connections → Data sources → Add data source**.
2. Select **Prometheus**.
3. Set the URL to your Prometheus server (e.g. `http://prometheus:9090`).
4. Click **Save & test**.

### 3. View the alert in Grafana

Once Prometheus evaluates the rule, the alert appears in Grafana under **Alerting → Alert rules** (grouped by the Prometheus data source) and in **Alerting → Alert groups**. Firing alerts are visible in the **Alerting** view and can be routed to contact points as described below.

## Option 2: Create a Grafana-Managed Alert

If you prefer Grafana to evaluate the alert directly (no Prometheus rule file required), create a Grafana-managed alert rule.

### 1. Create the alert rule

1. Go to **Alerting → Alert rules → New alert rule**.
2. **Rule name:** `StellarTagsDBPoolWaiting`
3. **Folder:** choose or create a folder (e.g. `Stellar Tags`).
4. **Evaluation group:** create a group (e.g. `stellar-tags-db`) with an evaluation interval of `10s` (must be shorter than the `30s` duration).
5. **Data source:** select your Prometheus data source.
6. **Query:** enter the following PromQL:

   ```promql
   stellar_tags_db_pool_queries_waiting
   ```

7. **Condition:** set the reducer to **Last** and the threshold to **Is above** `5`.
8. **Pending period:** set to `30s` (equivalent to the Prometheus `for: 30s`).
9. **Labels:** add `severity: warning` and `component: database`.
10. **Annotations:** add `summary`, `description`, and `runbook_url: docs/runbooks/db-pool-saturation.md`.
