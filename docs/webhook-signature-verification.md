# Webhook Signature Verification

Every webhook POST sent by Stellar Tags includes an HMAC-SHA256 signature so
merchants can confirm the request genuinely came from the platform and has not
been tampered with in transit.

> **Related documentation**
> - [Webhook Events and Versioning](./webhook-events-and-versioning.md) — the
>   canonical reference for event schemas, payload fields, retry and dead-letter
>   queue (DLQ) behavior, and versioning rules.
> - This document is the single source of truth for HMAC signature computation
>   and verification. Event schemas and versioning rules live in the events doc
>   linked above.

## Headers

| Header | Description |
|---|---|
| `X-Webhook-Signature` | Hex-encoded HMAC-SHA256 of `"<unix_ts>.<raw JSON body>"`, signed with the webhook secret. |
| `X-Stellar-Tags-Signature` | Alias for `X-Webhook-Signature` — kept for backward compatibility. |
| `X-Webhook-Timestamp` | Unix timestamp (seconds since epoch) of the delivery. Included in the signed string to prevent replay attacks. |
| `traceparent` | W3C Trace Context header (`00-<trace-id>-<parent-id>-<flags>`) for the delivery attempt. Not part of the signed string. |
| `tracestate` | W3C Trace Context vendor state, forwarded when present. Not part of the signed string. |

> Prefer `X-Webhook-Signature` for new integrations.

## Delivery, retries, and concurrency

Stellar Tags delivers each webhook event to your endpoint with bounded retries
and per-destination concurrency limits. The contract is:

- **Retry-After is honored.** When your endpoint responds with a retryable
  failure (`429 Too Many Requests`, or `503 Service Unavailable`) and includes a
  `Retry-After` header, the next attempt is scheduled no earlier than the
  indicated delay. Both forms are supported: delay-seconds (e.g. `Retry-After: 30`)
  and an HTTP-date (e.g. `Retry-After: Wed, 21 Oct 2026 07:28:00 GMT`).
- **Retry delays are bounded.** `Retry-After` values are clamped to the platform
  maximum (currently 1 hour) and never shorten the platform's minimum backoff.
  Missing, malformed, or negative values fall back to the standard exponential
  backoff schedule. Retries stop after the configured maximum attempt count; the
  delivery is then marked as failed and surfaced in the delivery log.
- **Per-destination concurrency limits.** Each destination (webhook URL) has a
  bounded number of in-flight delivery attempts. When the limit is reached,
  additional deliveries for that destination are **deferred** (queued), not
  dropped, and are attempted as capacity frees up. Other destinations are not
  affected. Deferred deliveries still count against the retry/expiry window.
- **Idempotent ingestion by provider event ID.** Every event carries a stable
  provider event ID (the `id` field in the payload, also sent as the
  `X-Webhook-Event-Id` header). Receivers should treat this ID as the
  idempotency key: if the same event ID is delivered more than once (for example
  after a timeout where your endpoint already processed the event), acknowledge
  it with `2xx` and do not reprocess it. Stellar Tags treats a `2xx` response as
  success and will not retry; duplicate deliveries only occur when a previous
  attempt did not receive a `2xx` acknowledgement.
- **Trace context propagation.** Each delivery attempt includes W3C Trace Context
  headers (`traceparent`, and `tracestate` when present) so you can correlate
  your logs with Stellar Tags' traces. These headers are informational and are
  not covered by the signature; do not reject deliveries based on them.

### Delivery ordering

Ordering is **per destination and per event stream**, not global:

- Events for the same destination are dispatched in the order they were
  created. A destination is a single registered webhook URL; two URLs on the
  same account are independent streams and may observe events in different
  orders relative to each other.
- **Ordering is best-effort once a retry occurs.** When an attempt fails and is
  scheduled for retry, later events for that destination are not blocked behind
  it. This means a receiver can observe event `B` before a retried event `A`.
  Ordering is therefore only guaranteed for deliveries that succeed on their
  first attempt.
- **Deferred deliveries preserve enqueue order.** When a destination is at its
  concurrency limit, queued deliveries are attempted in the order they were
  enqueued, subject to the retry caveat above.
- **Do not rely on arrival order for correctness.** Use the event's
  `created_at` (or the provider event ID when ordering is not meaningful) to
  reconcile state, and treat out-of-order arrival as a normal condition.

### Retry and backoff schedule

Retryable outcomes are network errors, timeouts, `408`, `429`, and any `5xx`
response. All other `4xx` responses are treated as permanent failures and are
not retried.

| Attempt | Delay before attempt (default) |
|---|---|
| 1 | immediate |
| 2 | ~30 seconds |
| 3 | ~2 minutes |
| 4 | ~10 minutes |
| 5 | ~1 hour |
| 6 | ~6 hours (final attempt) |

- Delays are exponential with jitter, so the actual delay for a given attempt
  varies within a window around the values above.
- A valid `Retry-After` header on a `429` or `503` response overrides the
  computed delay for the next attempt, clamped to the platform maximum of
  1 hour and never shorter than the minimum backoff.
- The default schedule is 6 attempts over roughly 7 hours. Attempts stop early
  on any `2xx` response or on a permanent `4xx` failure.
- A delivery that exhausts all attempts is marked **failed** and moved to the
  dead-letter queue (see below).

### Dead-letter queue (DLQ) and recovery

Deliveries that exhaust their retry budget, or that fail permanently, are
recorded in the destination's dead-letter queue rather than discarded.

- **Inspection.** Failed deliveries appear in the delivery log with the last
  response status, the last error (for example `connection refused` or
  `timeout after 10s`), the attempt count, and the provider event ID. Error
  details never include your webhook secret or the full signed string.
- **Replay.** An operator can replay a dead-lettered delivery from the delivery
  log. Replay re-enqueues the original payload with a **fresh**
  `X-Webhook-Timestamp` and a newly computed signature, so the receiver's
  replay-attack guard accepts it. The provider event ID is unchanged, so
  receivers that deduplicate on it will not reprocess an event they already
  accepted.
- **Retention.** Dead-lettered deliveries are retained for 30 days by default;
  after that they are purged. Replay after the retention window is not
  possible and the event must be reconciled from the API.
- **Recovery after an outage.** If your endpoint is down for longer than the
  retry window, expect a burst of replayed deliveries once it recovers. Because
  replays are not ordered relative to each other, receivers must be idempotent
  and order-tolerant (see above).

### Duplicate delivery and consumer idempotency

Duplicates are expected and are not an error condition:

- A duplicate occurs whenever a previous attempt did not receive a `2xx`
  acknowledgement — for example a timeout after your endpoint already processed
  the event, or a `2xx` that was lost in transit.
- Deduplicate on the provider event ID (`X-Webhook-Event-Id`, also the payload
  `id`). Record the ID durably **before** acknowledging, and return `2xx` for
  any ID you have already recorded.
- Deduplication records should be retained at least as long as the delivery
  retry window plus the DLQ retention period (30 days by default), since a
  replay can arrive well after the original attempt.
- A `2xx` response is the only signal that stops retries. Returning `2xx`
  before the event is durably accepted will cause the event to be lost.

### Environment-specific behavior

The defaults above describe the hosted production environment. Other
environments differ:

| Environment | Retry schedule | Max attempts | DLQ retention | Notes |
|---|---|---|---|---|
| Production | exponential with jitter, `Retry-After` honored | 6 | 30 days | Defaults documented in this guide. |
| Staging | same as production | 6 | 7 days | Deliveries are signed with staging secrets; never reuse production secrets. |
| Local / self-hosted development | short fixed backoff (seconds) | 3 | not retained | Intended for fast feedback; ordering and DLQ guarantees do not apply. |

- Environment limits are configuration, not part of the public contract. Read
  the effective values from the delivery log or the webhook settings endpoint
  rather than hard-coding them.
- Signatures are computed identically in every environment; only the secret
  and the retry/DLQ settings differ.

### Recommended receiver behavior

1. Verify the signature and timestamp as described above.
2. Look up the provider event ID (`X-Webhook-Event-Id` / payload `id`). If it has
   already been processed, return `200` without reprocessing.
3. On transient failure, return `429` or `503` with a `Retry-After` header to
   steer the retry schedule; return `4xx` (other than `429`) for permanent
   failures so Stellar Tags does not retry.
4. Return `2xx` only after the event has been durably accepted.
5. Do not assume arrival order; reconcile using `created_at` and the event ID.

### Verifying delivery behavior without exposing secrets

To confirm your endpoint's retry and idempotency handling, exercise it with a
locally generated signature rather than a real secret. The example below
computes a signature from a placeholder secret and prints only non-sensitive
values:

```bash
# Build a signed test request locally. The secret stays in the shell variable
# and is never echoed or logged.
TEST_SECRET='test-webhook-secret'
TS=$(date +%s)
BODY='{"id":"evt_test_123","event":"payment.created","created_at":"2026-01-01T00:00:00Z"}'
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$TEST_SECRET" -hex | awk '{print $NF}')

curl -i -X POST http://localhost:3000/webhook \
  -H 'Content-Type: application/json' \
  -H "X-Webhook-Timestamp: $TS" \
  -H "X-Webhook-Signature: $SIG" \
  -H 'X-Webhook-Event-Id: evt_test_123' \
  -d "$BODY"
```

Re-send the same command to confirm your receiver returns `2xx` for the
duplicate event ID without reprocessing. To confirm retry handling, have the
endpoint return `503` with `Retry-After: 5` and check that the next attempt
arrives no earlier than five seconds later.
=======

## How the signature is computed

```
signed_string = unix_timestamp + "." + raw_JSON_body
HMAC-SHA256( key=<webhook_secret>, message=<signed_string> )
```

`unix_timestamp` is the value of the `X-Webhook-Timestamp` header (an integer number
of seconds since the Unix epoch).  The raw JSON body is the exact byte sequence sent
over the wire.  The webhook secret is the value you supplied when registering your
webhook URL.

## Test verification endpoint

To validate a payload and signature before wiring up production code, send the
payload and the secret to `POST /api/v1/webhooks/verify-test` and include the
signature in the `X-Webhook-Signature` header. Because signatures are computed
over the raw body bytes, pass the payload as a JSON **string** exactly as it was
sent over the wire:

```bash
curl -X POST https://api.stellar-tags.example/api/v1/webhooks/verify-test \
  -H 'Content-Type: application/json' \
  -H 'X-Webhook-Signature: <hex-signature>' \
  -d '{
    "secret": "your_webhook_secret",
    "payload": "{\"event\":\"payment.created\",\"id\":\"evt_123\",\"amount\":42}"
  }'
```

A successful response looks like:

```json
{
  "ok": true,
  "valid": true,
  "message": "Webhook signature verification succeeded.",
  "expectedSignature": "<hex-signature>",
  "receivedSignature": "<hex-signature>"
}
```

When the signature is wrong, the endpoint responds with `401` and a detailed
error payload including the expected and received values.

## Verifying in Node.js

```js
const crypto = require('crypto');

/**
 * Returns true when the timestamp + body match the signature.
 *
 * @param {string} secret      - The webhook secret you registered.
 * @param {string} timestamp   - Value of the X-Webhook-Timestamp header.
 * @param {string} rawBody     - The raw request body (Buffer or string).
 * @param {string} sigHeader   - Value of the X-Webhook-Signature header.
 */
function verifySignature(secret, timestamp, rawBody, sigHeader) {
  const signedString = `${timestamp}.${rawBody}`;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(signedString)
    .digest('hex');

  // Constant-time comparison prevents timing-oracle attacks.
  return crypto.timingSafeEqual(
    Buffer.from(expected, 'hex'),
    Buffer.from(sigHeader, 'hex'),
  );
}

// Express example ─ use express.raw() to keep the body as a Buffer.
app.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const sig = req.headers['x-webhook-signature'];
  const ts = req.headers['x-webhook-timestamp'];

  // Reject deliveries older than 5 minutes to prevent replay attacks.
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) {
    return res.status(401).json({ error: 'Timestamp missing or too old' });
  }
  if (!sig || !verifySignature(process.env.WEBHOOK_SECRET, ts, req.body, sig)) {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  const payload = JSON.parse(req.body.toString());
  console.log('Verified webhook event:', payload.event);
  res.sendStatus(200);
});
```

## Verifying in Python

```python
import hashlib
import hmac
import json
import time
from flask import Flask, request, abort

app = Flask(__name__)
WEBHOOK_SECRET = b"your_webhook_secret"

@app.route("/webhook", methods=["POST"])
def webhook():
    raw_body = request.get_data()  # keep raw bytes before parsing
    sig = request.headers.get("X-Webhook-Signature", "")
    ts = request.headers.get("X-Webhook-Timestamp", "")

    # Reject deliveries older than 5 minutes.
    if not ts or abs(time.time() - int(ts)) > 300:
        abort(401, "Timestamp missing or too old")

    signed_string = f"{ts}.".encode() + raw_body
    expected = hmac.new(WEBHOOK_SECRET, signed_string, hashlib.sha256).hexdigest()
    # hmac.compare_digest performs a constant-time comparison, preventing
    # timing attacks that could otherwise leak the expected signature byte by byte.
    if not hmac.compare_digest(expected, sig):
        abort(401, "Invalid signature")

    payload = json.loads(raw_body)
    print("Verified event:", payload["event"])
    return "", 200
```

## Verifying in Go

Requires **Go 1.21+**.

```go
// Go 1.21+
package main

import (
    "crypto/hmac"
    "crypto/sha256"
    "encoding/hex"
    "io"
    "net/http"
    "strconv"
    "time"
)

func verifySignature(secret []byte, timestamp, rawBody []byte, sigHeader string) bool {
    signed := append(timestamp, '.')
    signed = append(signed, rawBody...)
    mac := hmac.New(sha256.New, secret)
    mac.Write(signed)
    expected := hex.EncodeToString(mac.Sum(nil))
    // hmac.Equal performs a constant-time comparison, preventing timing
    // attacks that could otherwise leak the expected signature byte by byte.
    // A plain == comparison is not constant-time and must not be used here.
    return hmac.Equal([]byte(expected), []byte(sigHeader))
}

func webhookHandler(w http.ResponseWriter, r *http.Request) {
    body, _ := io.ReadAll(r.Body)
    sig := r.Header.Get("X-Webhook-Signature")
    tsStr := r.Header.Get("X-Webhook-Timestamp")

    ts, err := strconv.ParseInt(tsStr, 10, 64)
    if err != nil || abs64(time.Now().Unix()-ts) > 300 {
        http.Error(w, "Timestamp missing or too old", http.StatusUnauthorized)
        return
    }

    if !verifySignature([]byte("your_webhook_secret"), []byte(tsStr), body, sig) {
        http.Error(w, "Invalid signature", http.StatusUnauthorized)
        return
    }
    // process payload ...
    w.WriteHeader(http.StatusOK)
}

func abs64(n int64) int64 {
    if n < 0 { return -n }
    return n
}
```

## Security recommendations

- **Always verify** the signature before trusting the payload.
- Use **`timingSafeEqual`** (or `hmac.compare_digest` in Python, `hmac.Equal`
  in Go) — regular string equality is vulnerable to timing attacks.
- Rotate your webhook secret immediately if you suspect it has been leaked.
- **Always reject** requests whose `X-Webhook-Timestamp` is more than five
  minutes in the past — the timestamp is now part of the signature so replayed
  requests will fail verification after the window closes.

## Replay-attack guard

Because `X-Webhook-Timestamp` is now part of the signed string, an attacker who
captures a valid delivery cannot reuse it after the tolerance window has passed —
the timestamp in the captured request will be too old and the signature will no
longer match a freshly-computed one using the current time.

Reject deliveries whose `X-Webhook-Timestamp` differs from the current time by
more than five minutes:

```js
app.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const sig = req.headers['x-webhook-signature'];
  const ts = req.headers['x-webhook-timestamp'];

  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) {
    return res.status(401).json({ error: 'Timestamp missing or too old — possible replay attack' });
  }
  if (!verifySignature(process.env.WEBHOOK_SECRET, ts, req.body, sig)) {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  const payload = JSON.parse(req.body.toString());
  console.log('Verified webhook event:', payload.event);
  res.sendStatus(200);
});
```

## How Stellar Tags stores your webhook secret

Your webhook secret is stored using **envelope encryption** so that a compromise
of the application database alone does not expose signing secrets:

- Each secret is encrypted with its own randomly generated **data key**.
- The data key is wrapped (encrypted) by a **KMS key** managed by Stellar Tags.
- The wrapped data key and the **KMS key version** used to wrap it are stored
  alongside the ciphertext, so the secret can be decrypted and re-wrapped during
  key rotation.

This is an internal storage detail. **The signing secret value you registered is
unchanged** — signatures are still computed exactly as described above, and no
merchant-side code changes are required. Existing secrets are migrated to the
encrypted format in place; the migration is idempotent and safe to re-run.

When the KMS key is rotated, Stellar Tags re-wraps each stored data key under the
new key version without changing the underlying signing secret, so previously
issued signatures continue to verify.

## Event schemas, retries, and versioning

This document covers **signature verification only**. For everything else about
webhook deliveries, see
[Webhook Events and Versioning](./webhook-events-and-versioning.md), which is the
canonical reference for:

- Event type names and payload schemas (including required and optional fields).
- Retry schedule, backoff behavior, and dead-letter queue (DLQ) handling.
- Versioning rules, backward-compatibility guarantees, and deprecation policy.

Signature verification is independent of event versioning: the HMAC is computed
over the raw body bytes exactly as delivered, so the verification steps above
apply unchanged to every event version documented in the events reference.