# Grafana Dashboard & SLO Burn Alerts

This document describes the Grafana dashboard configuration and the SLO burn-rate alert rules, including how each alert links to an actionable runbook.

## SLO burn-rate alerts

SLO burn alerts are defined as Grafana alert rules (provisioned alongside the dashboard). Each alert evaluates a multi-window burn rate against the SLO error budget and routes to the on-call contact point.

Every burn alert MUST carry the following annotations so responders can act immediately:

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
