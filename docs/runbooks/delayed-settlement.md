# Delayed Settlement Runbook

## Overview

This runbook covers procedures for diagnosing and resolving delayed settlement events in the payment system. Delayed settlement occurs when payments are authorized but not settled within the expected timeframe.

**Severity:** P1 (Critical) if settlement delay exceeds 4 hours; P2 (High) if delay exceeds 1 hour.

**Owner:** Payments Platform Team
**Last Reviewed:** 2024-01-15
**Review Cadence:** Quarterly

## Symptoms

- Settlement batch jobs report incomplete or failed status
- Payment records stuck in `AUTHORIZED` or `PENDING_SETTLEMENT` state beyond SLA
- Settlement reconciliation reports show mismatched totals
- Customer reports of funds not received
- Alerts firing: `SettlementDelayHigh`, `SettlementBatchFailed`, `ReconciliationMismatch`

## Troubleshooting Index

Use this index to jump to the most common local and production failures. Each entry lists the symptom, the likely cause, the environment where it applies, and the recovery step. For deeper diagnostics, follow the linked section.

| Symptom | Likely cause | Environment | Recovery |
| --- | --- | --- | --- |
| Service never becomes ready; `/readyz` returns `503` | Invalid `settlement-config` ConfigMap or missing secret | Staging, production | Fix the offending key and restart — see [Validate settlement configuration](#5-validate-settlement-configuration) |
| Startup logs show `settlement config validated` but warnings about relaxed bounds | Local-only relaxed validation | Local development | Expected; no action unless testing strict behavior |
| `SettlementBatchFailed` alert; batch job in `Failed` state | Downstream provider outage or timeout | All | Check provider connectivity — see [Verify downstream settlement provider connectivity](#4-verify-downstream-settlement-provider-connectivity) |
| `SettlementDelayHigh` alert; queue depth climbing | Backlog or stalled consumer | All | Inspect queue depth and batch jobs — see [Inspect settlement queue depth](#2-inspect-settlement-queue-depth) |
| Payments stuck in `AUTHORIZED`/`PENDING_SETTLEMENT` beyond SLA | Stuck settlements or failed batch | All | Query stuck settlements — see [Query database for stuck settlements](#3-query-database-for-stuck-settlements) |
| `ReconciliationMismatch` alert | Mismatched totals after partial settlement | All | Run reconciliation check — see [Recovery Verification](#recovery-verification) |
| Provider calls fail with `http://` endpoint rejected | Plain `http://` provider URL outside local dev | Staging, production | Use an `https://` provider endpoint in the ConfigMap |
| Validation error naming a key but no value | Missing required secret | Staging, production | Provision the secret in the cluster secret store; the error reports only the key name |
| Local service starts but does not settle | Provider endpoint unreachable from local network | Local development | Confirm the local provider stub is running and reachable |

**Environment-specific behavior:**
- **Local development:** `http://` provider endpoints and relaxed timeout bounds are permitted; validation warnings are logged but do not block startup. Local failures are usually caused by an unreachable provider stub or a stale local database.
- **Staging and production:** validation is strict and blocks readiness on any error. Secrets come from the cluster secret store, not the ConfigMap. Most production failures trace to a misconfigured ConfigMap, a missing secret, or a downstream provider outage.
- **API integrators:** configuration changes that alter validation rules are backward compatible within a major version; new required keys are introduced with defaults so existing configurations continue to validate.

> **Security note:** never paste raw ConfigMap output or environment variables containing credentials, signing keys, or provider tokens into incident channels or tickets. Redact secret values before sharing diagnostics.

## Diagnostics

### 1. Check settlement service health

```bash
# Verify settlement service is running
kubectl get pods -n payments -l app=settlement-service

# Check recent logs for errors
kubectl logs -n payments -l app=settlement-service --tail=200 --since=1h | grep -i error

# Check service endpoints
curl -sf http://settlement-service.payments.svc.cluster.local:8080/healthz
curl -sf http://settlement-service.payments.svc.cluster.local:8080/readyz
```

### 2. Inspect settlement queue depth

```bash
# Check pending settlement queue
curl -sf http://settlement-service.payments.svc.cluster.local:8080/metrics | grep settlement_queue_depth

# Check batch job status
kubectl get jobs -n payments -l app=settlement-batch --sort-by=.metadata.creationTimestamp
```

### 3. Query database for stuck settlements

```bash
# Count payments stuck in settlement states
psql "$DATABASE_URL" -c "
  SELECT status, COUNT(*), MIN(updated_at) AS oldest
  FROM payments
  WHERE status IN ('AUTHORIZED', 'PENDING_SETTLEMENT')
    AND updated_at < NOW() - INTERVAL '1 hour'
  GROUP BY status;
"
```

### 4. Verify downstream settlement provider connectivity

```bash
# Check provider connectivity
curl -sf -o /dev/null -w "%{http_code}\n" https://api.settlement-provider.example.com/health

# Check recent provider API errors
kubectl logs -n payments -l app=settlement-service --since=30m | grep -i "provider" | grep -i "error"
```

### 5. Validate settlement configuration

Configuration validation runs at service startup and on every config reload. A failed validation prevents the service from accepting new settlement work, so a misconfigured `settlement-config` ConfigMap is a common cause of delayed settlement.

**Success path:** the service logs `settlement config validated` and `/readyz` returns `200`. Validation checks required keys, value ranges, and provider connectivity settings before the service reports ready.

**Boundary conditions:**
- Queue depth thresholds and batch sizes must be positive integers within the documented range; values at the boundary are accepted, values outside are rejected.
- Timeout and retry settings must be non-negative; `0` disables retries and is valid.
- Provider endpoint URLs must use `https://`; plain `http://` is rejected outside local development.

**Invalid-input failures:** validation errors are returned as structured messages naming the offending key and the expected constraint (for example `settlement.batchSize: must be between 1 and 1000`). Error messages never include secret values, signing material, or full provider credentials — only the key name and constraint. If a required secret is missing, the error reports the key name, not its value.

**Recovery:** fix the offending key in the ConfigMap, then restart the service to re-run validation:

```bash
# Inspect the current configuration (redact secrets before sharing)
kubectl get configmap settlement-config -n payments -o yaml

# Check validation errors from the last startup
kubectl logs -n payments -l app=settlement-service --since=10m | grep -i "config"

# Apply the corrected configuration and restart
kubectl apply -f config/settlement-config.yaml -n payments
kubectl rollout restart deployment/settlement-service -n payments
kubectl rollout status deployment/settlement-service -n payments
```

**Environment-specific behavior:**
- **Local development:** `http://` provider endpoints and relaxed timeout bounds are permitted; validation warnings are logged but do not block startup.
- **Staging and production:** validation is strict and blocks readiness on any error. Secrets are sourced from the cluster secret store, not the ConfigMap; a missing secret fails validation with the key name only.
- **API integrators:** configuration changes that alter validation rules are backward compatible within a major version; new required keys are introduced with defaults so existing configurations continue to validate.

> **Security note:** never paste raw ConfigMap output or environment variables containing credentials, signing keys, or provider tokens into incident channels or tickets. Redact secret values before sharing diagnostics.

## Dashboards and Alerts

- **Settlement Overview Dashboard:** https://grafana.example.com/d/settlement-overview
- **Payment Pipeline Dashboard:** https://grafana.example.com/d/payment-pipeline
- **Settlement Queue Alert:** https://grafana.example.com/alerting/settlement-queue-depth
- **Reconciliation Dashboard:** https://grafana.example.com/d/reconciliation
- **PagerDuty Service:** https://example.pagerduty.com/service/payments-platform

## Escalation

1. **T+0 min:** On-call engineer acknowledges alert and begins diagnostics.
2. **T+15 min:** If unresolved, escalate to Payments Platform secondary on-call.
3. **T+30 min:** Notify Payments Platform Team Lead and open incident channel `#inc-payments-settlement`.
4. **T+60 min:** Engage Settlement Provider support and notify Finance Operations.
5. **T+4 hours:** Escalate to Engineering Director and initiate customer communications.

**Contacts:**
- Payments Platform on-call: PagerDuty `payments-platform`
- Settlement Provider support: `support@settlement-provider.example.com`
- Finance Operations: `finops@example.com`

## Rollback

If a recent deployment caused the delay:

```bash
# Check recent deployments
kubectl rollout history deployment/settlement-service -n payments

# Roll back to previous version
kubectl rollout undo deployment/settlement-service -n payments

# Verify rollback
kubectl rollout status deployment/settlement-service -n payments
```

If a configuration change caused the delay:

```bash
# Revert settlement configuration
kubectl get configmap settlement-config -n payments -o yaml > /tmp/settlement-config-backup.yaml
kubectl apply -f config/settlement-config-previous.yaml -n payments

# Restart service to pick up config
kubectl rollout restart deployment/settlement-service -n payments
```

## Recovery Verification

After applying a fix, verify recovery:

```bash
# 1. Confirm service health
curl -sf http://settlement-service.payments.svc.cluster.local:8080/healthz

# 2. Confirm queue is draining
curl -sf http://settlement-service.payments.svc.cluster.local:8080/metrics | grep settlement_queue_depth

# 3. Confirm no stuck settlements remain
psql "$DATABASE_URL" -c "
  SELECT COUNT(*) FROM payments
  WHERE status IN ('AUTHORIZED', 'PENDING_SETTLEMENT')
    AND updated_at < NOW() - INTERVAL '1 hour';
"

# 4. Run reconciliation check
curl -sf -X POST http://settlement-service.payments.svc.cluster.local:8080/admin/reconcile

# 5. Verify batch job completes
kubectl get jobs -n payments -l app=settlement-batch --sort-by=.metadata.creationTimestamp | tail -5
```

**Recovery criteria:**
- Settlement queue depth returns to baseline (< 100)
- No payments stuck beyond SLA
- Reconciliation reports zero mismatches
- All alerts resolved

## Post-Incident

- File incident report within 48 hours
- Update this runbook with any new findings
- Add monitoring/alerting for newly discovered failure modes