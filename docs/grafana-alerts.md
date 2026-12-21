# Grafana Alerting: Stellar Tags Operational Alerts

This document explains how to import and configure the Stellar Tags operational alerts in Grafana:

- `StellarTagsDBPoolWaiting` — database connection pool saturation.
- `StellarTagsLedgerConfirmationLag` — submission-to-finality latency above the documented objective.
- `StellarTagsReconciliationBacklog` — oldest unreconciled intent age above the documented objective.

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

## Alert Overview

| Property | Value |
| --- | --- |
| Alert name | `StellarTagsDBPoolWaiting` |
| Metric | `stellar_tags_db_pool_queries_waiting` |
| Condition | `> 5` |
| Duration (`for`) | `30s` |
| Severity | `warning` |
| Summary | DB pool saturation: queries are waiting for a free connection |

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
10. **Annotations:**
    - **Summary:** `DB pool saturation: queries are waiting for a free connection`
    - **Description:** `stellar_tags_db_pool_queries_waiting is {{ $values.A.Value }} (threshold 5) for more than 30s.`
11. Click **Save rule and exit**.

### 2. Equivalent PromQL (for reference)

The rule fires when the gauge exceeds `5` for more than `30s`:

```promql
stellar_tags_db_pool_queries_waiting > 5
```

## Alert: `StellarTagsLedgerConfirmationLag`

This alert fires when the submission-to-finality latency (time from intent submission to ledger finality) exceeds the documented objective for a network. Percentiles are computed from the `stellar_tags_ledger_confirmation_seconds` histogram (submission-to-finality duration in seconds), labelled by `network`.

| Property | Value |
| --- | --- |
| Alert name | `StellarTagsLedgerConfirmationLag` |
| Metric | `stellar_tags_ledger_confirmation_seconds` (histogram) |
| Condition | p95 submission-to-finality `> 30s` for `10m` |
| Duration (`for`) | `10m` |
| Severity | `warning` |
| Summary | Ledger confirmation lag: p95 submission-to-finality exceeds the 30s objective |

The thresholds are derived from the documented objectives: the p95 submission-to-finality objective is **30 seconds** per network, and the p99 objective is **60 seconds**. The warning alert tracks the p95 objective; the critical alert tracks the p99 objective. Both are evaluated per `network` so a single degraded network does not mask a healthy one.

### PromQL

```promql
# Warning: p95 submission-to-finality above the 30s objective for 10m
histogram_quantile(
  0.95,
  sum by (network, le) (rate(stellar_tags_ledger_confirmation_seconds_bucket[5m]))
) > 30

# Critical: p99 submission-to-finality above the 60s objective for 10m
histogram_quantile(
  0.99,
  sum by (network, le) (rate(stellar_tags_ledger_confirmation_seconds_bucket[5m]))
) > 60
```

### Grafana-managed rule

1. **Rule name:** `StellarTagsLedgerConfirmationLag`
2. **Folder:** `Stellar Tags`
3. **Evaluation group:** `stellar-tags-ledger`, evaluation interval `1m`.
4. **Query:** the warning PromQL above (or the critical variant, as a separate rule).
5. **Condition:** **Is above** `30` (warning) or `60` (critical).
6. **Pending period:** `10m`.
7. **Labels:** `severity: warning` (or `critical`), `component: ledger`. Do **not** add per-network labels manually — the `network` label is produced by the query and is bounded to the configured networks.
8. **Annotations:**
   - **Summary:** `Ledger confirmation lag: p95 submission-to-finality exceeds the 30s objective`
   - **Description:** `network={{ $labels.network }} p95 submission-to-finality is {{ $values.A.Value }}s (objective 30s) for more than 10m.`

## Alert: `StellarTagsReconciliationBacklog`

This alert fires when the oldest unreconciled intent is older than the documented reconciliation objective for a network. The gauge `stellar_tags_reconciliation_oldest_unreconciled_seconds` reports the age in seconds of the oldest intent that has not yet been reconciled, labelled by `network`.

| Property | Value |
| --- | --- |
| Alert name | `StellarTagsReconciliationBacklog` |
| Metric | `stellar_tags_reconciliation_oldest_unreconciled_seconds` (gauge) |
| Condition | oldest unreconciled intent age `> 300s` for `10m` |
| Duration (`for`) | `10m` |
| Severity | `warning` |
| Summary | Reconciliation backlog: oldest unreconciled intent exceeds the 5m objective |

The threshold is derived from the documented objective: every intent should be reconciled within **5 minutes** (300 seconds) of finality. The warning alert fires at the objective; the critical alert fires at twice the objective (**10 minutes**), indicating a backlog that is not draining.

### PromQL

```promql
# Warning: oldest unreconciled intent older than the 5m objective
stellar_tags_reconciliation_oldest_unreconciled_seconds > 300

# Critical: oldest unreconciled intent older than twice the 5m objective
stellar_tags_reconciliation_oldest_unreconciled_seconds > 600
```

### Grafana-managed rule

1. **Rule name:** `StellarTagsReconciliationBacklog`
2. **Folder:** `Stellar Tags`
3. **Evaluation group:** `stellar-tags-reconciliation`, evaluation interval `1m`.
4. **Query:** the warning PromQL above (or the critical variant, as a separate rule).
5. **Condition:** **Is above** `300` (warning) or `600` (critical).
6. **Pending period:** `10m`.
7. **Labels:** `severity: warning` (or `critical`), `component: reconciliation`. Do **not** add per-network labels manually — the `network` label is produced by the query and is bounded to the configured networks.
8. **Annotations:**
   - **Summary:** `Reconciliation backlog: oldest unreconciled intent exceeds the 5m objective`
   - **Description:** `network={{ $labels.network }} oldest unreconciled intent age is {{ $values.A.Value }}s (objective 300s) for more than 10m.`
