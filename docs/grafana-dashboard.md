# Grafana Dashboard & SLO Burn Alerts

This document describes the Grafana dashboard configuration and the SLO burn-rate alert rules, including how each alert links to an actionable runbook.

## SLO burn-rate alerts

SLO burn alerts are defined as Grafana alert rules (provisioned alongside the dashboard). Each alert evaluates a multi-window burn rate against the SLO error budget and routes to the on-call contact point.

Every burn alert MUST carry the following annotations so responders can act immediately:


## Importing the Webhook Queue-Health Dashboard

The webhook panels live in the same dashboard JSON
(`docs/grafana-dashboard.json`) and are imported exactly as described above:
upload the file, select your Prometheus datasource for the `DS_PROMETHEUS`
input, and click **Import**. No hardcoded datasource UIDs are used, so the
dashboard is portable across environments (local, staging, production). If you
maintain a separate dashboard, copy the `Webhook Queue Health` row and keep the
`${DS_PROMETHEUS}` references intact.

## Sustained-Load Benchmark

The benchmark exercises the critical user journeys under a realistic request
mix and records tail latency, error rates, memory, database pool usage, and
upstream calls over time.

### Request mix

| Journey | Weight | Notes |
| --- | --- | --- |
| Registration | 20% | Creates accounts; includes federation address checks. |
| Federation lookup | 40% | Read-heavy `GET /federation` lookups. |
| Payment initiation | 25% | Writes payment intents and triggers upstream calls. |
| History | 15% | Paginated history reads. |

### Running the benchmark

```sh
# Start the stack (server + Postgres + Redis) with the benchmark profile.
docker compose -f docker-compose.bench.yml up -d

# Run the sustained-load benchmark for 10 minutes at the configured rate.
pnpm bench:sustained -- --duration 10m --rate 50

# Results are written to bench/results/<timestamp>/ (JSON + summary.md).
```

The benchmark records the following over time:

- **Tail latency**: p50, p95, p99, and max per journey.
- **Errors**: counts by status code and by journey.
- **Memory**: resident memory and V8 heap usage sampled every 5s.
- **Pool usage**: open/busy/waiting connections sampled every 5s.
- **Upstream calls**: federation and payment-provider call counts and latency.

### Interpreting results

Compare p99 latency and error rate against the thresholds in
`bench/thresholds.json`. A run fails if any journey exceeds its p99 budget or
if the error rate exceeds 1%. Rising pool `waiting` counts alongside flat
throughput indicate pool saturation; growing heap usage without recovery
indicates a leak.

### Fault injection and cold start

```sh
# Inject upstream failures/timeouts to verify graceful degradation.
pnpm bench:faults -- --scenario upstream-timeout --duration 2m

# Measure cold-start latency (empty caches, fresh pool) before steady state.
pnpm bench:cold-start -- --iterations 20
```

## Template Variables

| Variable | Description |
| Annotation | Purpose |
| --- | --- |
| `summary` | One-line description of the burn condition (SLO, window, burn rate). |
| `description` | What the alert means and the expected impact. |
| `runbook_url` | Direct link to the actionable runbook for this SLO. |
| `dashboard_url` | Link to the relevant dashboard panel. |

### Runbook mapping

| Alert | SLO | Runbook |
| --- | --- | --- |
| `SLOBurnFast` | Availability / latency SLO (fast burn, 5m/1h windows) | [docs/runbooks/delayed-settlement.md](./runbooks/delayed-settlement.md) |
| `SLOBurnSlow` | Availability / latency SLO (slow burn, 30m/6h windows) | [docs/runbooks/delayed-settlement.md](./runbooks/delayed-settlement.md) |

> Assumption: the runbook path is relative to the repository root. When provisioning alerts to Grafana, set `runbook_url` to the absolute URL of the runbook in the deployed docs site (or the repository blob URL) so the link resolves from the alert notification.

### Example alert rule annotations

```yaml
annotations:
  summary: "SLO fast burn: {{ $labels.slo }} ({{ $value }}x)"
  description: "Error budget is burning fast; follow the runbook to triage."
  runbook_url: "https://github.com/<org>/<repo>/blob/main/docs/runbooks/delayed-settlement.md"
  dashboard_url: "https://grafana.example.com/d/slo-overview"
```

## Behavior

- **Success path:** burn rate exceeds the threshold for the configured windows; the alert fires with `runbook_url` populated and routes to the on-call contact point.
- **Boundary:** burn rate at or below the threshold does not fire; alerts resolve automatically once the burn rate returns below threshold.
- **Failure/recovery:** if the runbook link is missing or unreachable, the alert still fires (routing is not blocked) and the `summary`/`description` remain actionable. Recovery is confirmed when the alert transitions back to normal and the runbook's verification steps pass.

## Diagnostics & safety

- Alert annotations must never include credentials, tokens, private payloads, or sensitive account data.
- Keep `runbook_url` and `dashboard_url` as static, non-secret links.
