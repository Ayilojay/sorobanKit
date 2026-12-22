# Webhook Events and Versioning

This document is the canonical reference for the webhook event schemas, delivery semantics, retry/backoff behavior, dead-letter handling, and versioning rules used by the platform. It reflects the current implementation across:

- `src/models/Webhook.js` — webhook registration model
- `src/routes/v1/webhooks.js` — webhook management API
- `src/webhookWorker.js` — delivery worker (primary service)
- `stellar-payment-platform/src/routes/v1/webhookRoutes.js` — registration API (Stellar payment platform)
- `stellar-payment-platform/src/webhookWorker.js` — delivery worker (Stellar payment platform, BullMQ)
- `stellar-payment-platform/prisma/schema.prisma` — `WebhookEvent` lifecycle and correlation

For signature computation and verification details, see [`docs/webhook-signature-verification.md`](./webhook-signature-verification.md). This document does not duplicate that material.

---

## 1. Webhook Registration

### 1.1 Model (`src/models/Webhook.js`)

A webhook registration persists the following fields:

| Field | Type | Notes |
| --- | --- | --- |
| `url` | string | HTTPS endpoint receiving deliveries. |
| `secret` | string | **Encrypted at rest.** Returned in plaintext **once** at creation time only. Never returned by read/list endpoints. |
| `events` | JSON | Array of subscribed event type strings (see §2). |
| `active` | boolean | Inactive webhooks are skipped by the worker. |
| `createdAt` / `updatedAt` | timestamp | Standard model timestamps. |

### 1.2 Management API (`src/routes/v1/webhooks.js`)

- **Create** — returns the webhook record including the plaintext `secret` **once**. Clients must store it securely; it cannot be retrieved again.
- **List / Get** — returns webhook records **without** the secret.
- **Update** — updates `url`, `events`, or `active`. The secret is not rotated by this endpoint.
- **Delete** — performs a **soft delete** (record is retained for audit) and writes an **activity log** entry. Soft-deleted webhooks are not delivered to.

### 1.3 Registration response (`stellar-payment-platform/src/routes/v1/webhookRoutes.js`)

The Stellar payment platform registration endpoint follows the same contract:

- The response includes the webhook identifier, `url`, subscribed `events`, and the plaintext `secret`.
- The `secret` is returned **once** in the registration response and is not exposed on subsequent reads.
- Signatures are computed with **HMAC-SHA256** over the canonical signed string described in [`docs/webhook-signature-verification.md`](./webhook-signature-verification.md).

---

## 2. Event Types and Payload Schemas

Every delivery is a JSON object with the following envelope:

| Field | Type | Description |
| --- | --- | --- |
| `event` | string | Event type name (e.g. `payment.completed`). |
| `event_id` | string | Unique identifier for this event occurrence. Stable across retries of the same event. |
| `timestamp` | string (ISO 8601) | Time the event occurred. |
| `data` | object | Event-specific payload (see below). |

> **Assumption affecting clients:** `event_id` is stable across retries and dead-letter replays of the same event. Consumers should deduplicate on `event_id`.

### 2.1 Event catalog

The following event types are documented as the supported catalog. Each event's `data` object contains the fields listed.

#### `payment.completed`

Emitted when a payment reaches a terminal success state.

| `data` field | Type | Description |
| --- | --- | --- |
| `payment_id` | string | Payment identifier. |
| `amount` | string | Amount as a decimal string. |
| `currency` | string | ISO currency code. |
| `status` | string | `completed`. |
| `completed_at` | string (ISO 8601) | Completion time. |

#### `payment.failed`

Emitted when a payment fails.

| `data` field | Type | Description |
| --- | --- | --- |
| `payment_id` | string | Payment identifier. |
| `amount` | string | Amount as a decimal string. |
| `currency` | string | ISO currency code. |
| `status` | string | `failed`. |
| `failure_reason` | string | Machine-readable failure code. |

#### `payment.refunded`

Emitted when a payment is refunded.

| `data` field | Type | Description |
| --- | --- | --- |
| `payment_id` | string | Payment identifier. |
| `refund_id` | string | Refund identifier. |
| `amount` | string | Refunded amount as a decimal string. |
| `currency` | string | ISO currency code. |

#### `payout.completed`

Emitted when a payout settles.

| `data` field | Type | Description |
| --- | --- | --- |
| `payout_id` | string | Payout identifier. |
| `amount` | string | Amount as a decimal string. |
| `currency` | string | ISO currency code. |
| `status` | string | `completed`. |

#### `payout.failed`

Emitted when a payout fails.

| `data` field | Type | Description |
| --- | --- | --- |
| `payout_id` | string | Payout identifier. |
| `amount` | string | Amount as a decimal string. |
| `currency` | string | ISO currency code. |
| `status` | string | `failed`. |
| `failure_reason` | string | Machine-readable failure code. |

#### `account.updated`

Emitted when account metadata changes.

| `data` field | Type | Description |
| --- | --- | --- |
| `account_id` | string | Account identifier. |
| `changes` | object | Map of changed field names to new values. |

> **Note:** Event payloads never include the webhook `secret`, signing material, or credentials. Consumers must not expect sensitive account data beyond the identifiers and amounts listed above.

---

## 3. Signing Headers and Canonical Signed String

Deliveries are signed with **HMAC-SHA256**. The signature is sent in a request header alongside a timestamp header to support replay protection. The exact header names, canonical signed string construction, and verification algorithm are specified in [`docs/webhook-signature-verification.md`](./webhook-signature-verification.md).

Summary of guarantees:

- The signature covers the canonical signed string (timestamp + raw request body) as defined in the signature verification doc.
- Consumers must verify the signature against the **raw** request body before parsing JSON.
- Signature verification failures must be treated as delivery failures (see §4).

---

## 4. Delivery, Retry, and Backoff

### 4.1 Primary worker (`src/webhookWorker.js`)

| Constant | Value | Meaning |
| --- | --- | --- |
| `MAX_ATTEMPTS` | `5` | Maximum delivery attempts before dead-lettering. |
| `BASE_BACKOFF_MS` | `1000` | Base delay for exponential backoff. |

**Retryable HTTP status codes:** `429`, `500`, `502`, `503`, `504`.

**Backoff:** Exponential backoff derived from `BASE_BACKOFF_MS` (attempt *n* waits `BASE_BACKOFF_MS * 2^(n-1)` before the next attempt, subject to jitter/implementation details in the worker).

**Non-retryable outcomes:** Any `2xx` response is success. `4xx` responses other than `429` are treated as permanent failures and are not retried.

**Dead-letter promotion:** After `MAX_ATTEMPTS` failed attempts, the delivery is promoted to the dead-letter queue (DLQ) and DLQ metrics are incremented.

**URL redaction:** Worker logs and DLQ records redact the destination URL so that query parameters or path segments that may contain tokens are not exposed in diagnostics.

### 4.2 Stellar payment platform worker (`stellar-payment-platform/src/webhookWorker.js`)

The Stellar payment platform uses **BullMQ** for delivery.

| Setting | Value | Meaning |
| --- | --- | --- |
| Queue name | `webhook-deliveries` | BullMQ queue for outbound deliveries. |
| `WEBHOOK_TIMEOUT_MS` | `10000` | Per-attempt HTTP timeout (10 seconds). |
| `MAX_WEBHOOK_ATTEMPTS` | `5` | Maximum attempts before DLQ promotion. |
| `MAX_RETRY_BACKLOG_DAYS` | `3` | Maximum age of retry backlog; older pending retries are not attempted. |

**DLQ payload shape:** When a delivery is promoted to the dead-letter queue, the DLQ record is emitted as a `webhook.delivery_failed` event with the following shape:

| Field | Type | Description |
| --- | --- | --- |
| `event` | string | `webhook.delivery_failed`. |
| `webhook_id` | string | Webhook registration identifier. |
| `event_id` | string | Original event identifier (correlates to the failed delivery). |
| `attempts` | number | Number of attempts made. |
| `last_status` | number \| null | Last HTTP status observed, if any. |
| `last_error` | string | Redacted error description. |
| `failed_at` | string (ISO 8601) | Time of DLQ promotion. |

> **Redaction:** `last_error` and any logged URL are redacted; signing material and the webhook secret are never included in DLQ records.

### 4.3 `WebhookEvent` lifecycle (`stellar-payment-platform/prisma/schema.prisma`)

The `WebhookEvent` model tracks each delivery attempt lifecycle:

- **Status lifecycle:** `pending` → `delivered` (terminal success) or `failed` → `dead_letter` (terminal failure after max attempts).
- **`originalEventId`:** Correlates retries and DLQ replays back to the original event occurrence. Replays preserve `originalEventId` so consumers can deduplicate.

**Replay behavior:** Dead-lettered deliveries can be replayed. A replay re-enqueues the delivery on the `webhook-deliveries` queue with the same `event_id` / `originalEventId`, resetting the attempt counter. Replays are subject to `MAX_RETRY_BACKLOG_DAYS`; events older than the backlog window are not replayed automatically.

---

## 5. Versioning Rules

Webhook payloads are versioned to allow additive evolution without breaking consumers.

### 5.1 Additive-only changes

- New fields may be **added** to `data` objects at any time. Consumers must ignore unknown fields.
- New event types may be added to the catalog. Consumers must ignore event types they do not subscribe to.
- Existing fields will not be removed or have their type changed within a major version.

### 5.2 Breaking changes and deprecation window

- Breaking changes (field removal, type change, semantic change) require a **new major version**.
- Deprecated fields remain present for a **deprecation window of at least 90 days** after announcement, during which both old and new fields are populated.
- Deprecation notices are communicated via release notes and, where applicable, a `deprecated` marker in the event catalog.

### 5.3 Version field / header

- The event envelope carries the schema version via the `event` type and, for breaking changes, a versioned event name (e.g. `payment.completed.v2`).
- Consumers should pin to the event names they handle and treat unknown versions as ignorable.

### 5.4 Compatibility and rollout approach

1. **Announce** the change and deprecation window in release notes.
2. **Dual-write** old and new fields during the deprecation window.
3. **Roll out** the new version to a subset of deliveries (canary) where feasible, monitoring DLQ metrics and consumer error rates.
4. **Remove** deprecated fields only after the deprecation window elapses and consumers have migrated.
5. **Document** the change in this file and in the event catalog.

---

## 6. Environment-Specific Behavior

- **Retry backlog window:** `MAX_RETRY_BACKLOG_DAYS` (3 days) applies to the Stellar payment platform worker. The primary worker's retry behavior is governed by `MAX_ATTEMPTS` and `BASE_BACKOFF_MS` without a backlog-day cap.
- **Queue backend:** The Stellar payment platform uses BullMQ (`webhook-deliveries`); the primary service uses its own worker loop. Operational dashboards and DLQ metrics differ by environment.
- **Timeout:** The Stellar payment platform enforces `WEBHOOK_TIMEOUT_MS` (10s) per attempt. Consumers should respond within this window to avoid retries.

---

## 7. Operational Guidance

- **Monitoring:** Track DLQ promotion rate (`webhook.delivery_failed`), retry volume, and per-status failure counts. Alert on sustained DLQ growth.
- **Diagnostics:** Logs and DLQ records redact destination URLs and never include secrets or signing material. Do not add raw payloads or secrets to logs.
- **Replay:** Use the DLQ replay path to re-enqueue failed deliveries within the backlog window. Replays preserve `event_id` for consumer deduplication.
- **Consumer checklist:**
  1. Verify HMAC-SHA256 signature per [`docs/webhook-signature-verification.md`](./webhook-signature-verification.md).
  2. Deduplicate on `event_id`.
  3. Respond `2xx` within `WEBHOOK_TIMEOUT_MS`.
  4. Ignore unknown fields and event types.
  5. Handle retryable status codes (`429`, `500`, `502`, `503`, `504`) by returning a retryable status or failing fast as appropriate.

---

## 8. Assumptions

- Event catalog entries in §2 reflect the currently implemented event types; new types follow the additive-only rule in §5.1.
- `event_id` stability across retries and replays is relied upon for deduplication.
- The signature header names and canonical string are owned by `docs/webhook-signature-verification.md`; this document intentionally links rather than duplicates them.
- Redaction behavior in logs and DLQ records is a security requirement; changes to redaction must be reviewed for credential exposure.