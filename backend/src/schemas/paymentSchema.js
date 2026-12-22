import { z } from 'zod';
import { StrKey } from '@stellar/stellar-sdk';

const stellarAddress = z
  .string()
  .min(1, 'Destination address is required')
  .refine((addr) => StrKey.isValidEd25519PublicKey(addr), 'Invalid Stellar address');

// Canonical payment lifecycle statuses. These are the only values that may be
// persisted; legacy values are mapped to these via `normalizePaymentStatus`.
export const PAYMENT_STATUSES = Object.freeze(['pending', 'submitted', 'confirmed', 'failed']);

// Allowed payment lifecycle transitions. A status may only move to one of the
// statuses listed here; anything else is rejected as a disallowed write.
export const PAYMENT_STATUS_TRANSITIONS = Object.freeze({
  pending: Object.freeze(['submitted', 'failed']),
  submitted: Object.freeze(['confirmed', 'failed']),
  confirmed: Object.freeze([]),
  failed: Object.freeze([]),
});

// Legacy persisted values mapped to their canonical equivalents.
const LEGACY_PAYMENT_STATUS_MAP = Object.freeze({
  created: 'pending',
  queued: 'pending',
  processing: 'submitted',
  sent: 'submitted',
  success: 'confirmed',
  succeeded: 'confirmed',
  complete: 'confirmed',
  completed: 'confirmed',
  error: 'failed',
  rejected: 'failed',
});

/**
 * Normalize a persisted payment status to its canonical value.
 * Returns `undefined` for unknown values so callers can reject the write.
 */
export function normalizePaymentStatus(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (PAYMENT_STATUSES.includes(normalized)) return normalized;
  return LEGACY_PAYMENT_STATUS_MAP[normalized];
}

/**
 * Assert that a payment may transition from `from` to `to`.
 * Throws a descriptive error for unknown or disallowed transitions.
 */
export function assertPaymentTransition(from, to) {
  const fromStatus = normalizePaymentStatus(from);
  const toStatus = normalizePaymentStatus(to);
  if (!fromStatus) throw new Error(`Unknown payment status: ${String(from)}`);
  if (!toStatus) throw new Error(`Unknown payment status: ${String(to)}`);
  if (fromStatus === toStatus) return toStatus;
  const allowed = PAYMENT_STATUS_TRANSITIONS[fromStatus] || [];
  if (!allowed.includes(toStatus)) {
    throw new Error(`Disallowed payment transition: ${fromStatus} -> ${toStatus}`);
  }
  return toStatus;
}

// Canonical webhook lifecycle statuses and their allowed transitions.
export const WEBHOOK_STATUSES = Object.freeze(['received', 'processing', 'delivered', 'failed']);

export const WEBHOOK_STATUS_TRANSITIONS = Object.freeze({
  received: Object.freeze(['processing', 'failed']),
  processing: Object.freeze(['delivered', 'failed']),
  delivered: Object.freeze([]),
  failed: Object.freeze([]),
});

const LEGACY_WEBHOOK_STATUS_MAP = Object.freeze({
  pending: 'received',
  queued: 'received',
  in_progress: 'processing',
  retrying: 'processing',
  success: 'delivered',
  succeeded: 'delivered',
  complete: 'delivered',
  completed: 'delivered',
  error: 'failed',
  dead: 'failed',
});

/**
 * Normalize a persisted webhook status to its canonical value.
 * Returns `undefined` for unknown values so callers can reject the write.
 */
export function normalizeWebhookStatus(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (WEBHOOK_STATUSES.includes(normalized)) return normalized;
  return LEGACY_WEBHOOK_STATUS_MAP[normalized];
}

/**
 * Assert that a webhook may transition from `from` to `to`.
 * Throws a descriptive error for unknown or disallowed transitions.
 */
export function assertWebhookTransition(from, to) {
  const fromStatus = normalizeWebhookStatus(from);
  const toStatus = normalizeWebhookStatus(to);
  if (!fromStatus) throw new Error(`Unknown webhook status: ${String(from)}`);
  if (!toStatus) throw new Error(`Unknown webhook status: ${String(to)}`);
  if (fromStatus === toStatus) return toStatus;
  const allowed = WEBHOOK_STATUS_TRANSITIONS[fromStatus] || [];
  if (!allowed.includes(toStatus)) {
    throw new Error(`Disallowed webhook transition: ${fromStatus} -> ${toStatus}`);
  }
  return toStatus;
}

// Default decimal scale per asset code. Assets not listed fall back to the
// Stellar network default of 7 decimal places. Callers may override the scale
// explicitly (e.g. from asset metadata) via `assertAmountPrecision`.
export const DEFAULT_ASSET_SCALE = 7;

export const ASSET_SCALES = Object.freeze({
  XLM: 7,
  USDC: 6,
  USDT: 6,
});

/**
 * Resolve the decimal scale for an asset code. Returns `undefined` when the
 * asset is unknown and no explicit scale was supplied, so callers can decide
 * whether to reject or fall back.
 */
export function resolveAssetScale(asset, explicitScale) {
  if (Number.isInteger(explicitScale) && explicitScale >= 0) return explicitScale;
  if (typeof asset !== 'string') return undefined;
  const code = asset.trim().toUpperCase();
  if (Object.prototype.hasOwnProperty.call(ASSET_SCALES, code)) return ASSET_SCALES[code];
  return DEFAULT_ASSET_SCALE;
}

/**
 * Count fractional digits in a decimal string. Returns `undefined` for values
 * that are not a plain non-negative decimal (e.g. scientific notation, NaN).
 */
export function countFractionalDigits(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
  const dot = trimmed.indexOf('.');
  return dot === -1 ? 0 : trimmed.length - dot - 1;
}

/**
 * Assert that an amount string does not exceed the selected asset's scale.
 * Throws an actionable error when precision is too high or the value is not a
 * plain decimal string.
 */
export function assertAmountPrecision(amount, asset, explicitScale) {
  const scale = resolveAssetScale(asset, explicitScale);
  if (scale === undefined) {
    throw new Error(`Unknown asset scale for asset: ${String(asset)}`);
  }
  const digits = countFractionalDigits(amount);
  if (digits === undefined) {
    throw new Error('Amount must be a plain decimal string');
  }
  if (digits > scale) {
    throw new Error(
      `Amount precision exceeds ${scale} decimal place(s) allowed for ${String(asset).trim().toUpperCase()}`,
    );
  }
  return scale;
}

const paymentStatusSchema = z
  .string()
  .transform((val, ctx) => {
    const normalized = normalizePaymentStatus(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unknown payment status: ${val}`,
      });
      return z.NEVER;
    }
    return normalized;
  });

const amountSchema = z
  .string()
  .min(1, 'Amount is required')
  .refine((val) => !Number.isNaN(Number(val)) && Number(val) > 0, 'Amount must be a positive number');

export const paymentSchema = z
  .object({
    destinationAddress: stellarAddress,
    amount: amountSchema,
    asset: z.string().min(1, 'Asset is required'),
    memo: z.string().max(28, 'Memo must be 28 characters or fewer').optional(),
  })
  .superRefine((data, ctx) => {
    const digits = countFractionalDigits(data.amount);
    if (digits === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['amount'],
        message: 'Amount must be a plain decimal string',
      });
      return;
    }
    const scale = resolveAssetScale(data.asset);
    if (scale === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['asset'],
        message: `Unknown asset scale for asset: ${data.asset}`,
      });
      return;
    }
    if (digits > scale) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['amount'],
        message: `Amount precision exceeds ${scale} decimal place(s) allowed for ${data.asset.trim().toUpperCase()}`,
      });
    }
  });

// Runtime schema for payment API responses returned by the dashboard client.
// Mirrors the PaymentResponse shape in docs/openapi.json so contract drift is
// caught at runtime rather than surfacing as undefined fields in the UI.
export const paymentResponseSchema = z.object({
  id: z.string().min(1, 'Payment id is required'),
  status: paymentStatusSchema,
  destinationAddress: stellarAddress,
  amount: amountSchema,
  asset: z.string().min(1, 'Asset is required'),
  memo: z.string().max(28, 'Memo must be 28 characters or fewer').optional(),
  transactionHash: z.string().min(1).optional(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }).optional(),
});

export const paymentListResponseSchema = z.object({
  items: z.array(paymentResponseSchema),
  cursor: z.string().optional(),
});

/**
 * Payment data model diagram (derived from the schemas above so this stays a
 * single source of truth).
 *
 *   Payment (paymentSchema / paymentResponseSchema)
 *   ├─ id                 string            (response only, server-assigned)
 *   ├─ status             PaymentStatus     (pending|submitted|confirmed|failed)
 *   ├─ destinationAddress StellarAddress    (valid Ed25519 public key)
 *   ├─ amount             string            (positive decimal, string-encoded)
 *   ├─ asset              Asset             ({ code, issuer? })
 *   ├─ memo?              string            (<= 28 chars)
 *   ├─ transactionHash?   string            (response only, set once submitted)
 *   ├─ createdAt          ISO-8601 datetime (response only)
 *   └─ updatedAt?         ISO-8601 datetime (response only)
 *
 *   Asset (assetSchema)
 *   ├─ code               string            (asset ticker, e.g. XLM / USDC)
 *   └─ issuer?            StellarAddress    (required for non-native assets)
 *
 *   PaymentList (paymentListResponseSchema)
 *   ├─ items              Payment[]
 *   └─ cursor?            string            (opaque pagination cursor)
 *
 *   PaymentStatus lifecycle (PAYMENT_STATUS_TRANSITIONS):
 *   pending -> submitted -> confirmed
 *   pending -> failed
 *   submitted -> failed
 *   confirmed, failed are terminal.
 *
 *   WebhookStatus lifecycle (WEBHOOK_STATUS_TRANSITIONS):
 *   received -> processing -> delivered
 *   received -> failed
 *   processing -> failed
 *   delivered, failed are terminal.
 */

/**
 * Glossary of payment-domain terms used by contributors, operators, and API
 * integrators. Kept next to the schemas so terminology tracks the model.
 */
export const PAYMENT_GLOSSARY = Object.freeze({
  Payment: 'A single transfer request from a source to a Stellar destination address.',
  PaymentStatus:
    'Canonical lifecycle state of a payment: pending, submitted, confirmed, or failed. Legacy values are normalized on read/write.',
  PaymentTransition:
    'An allowed move between PaymentStatus values; disallowed moves are rejected by assertPaymentTransition.',
  DestinationAddress:
    'The recipient Stellar account, validated as an Ed25519 public key via StrKey.',
  Amount:
    'Positive decimal value encoded as a string to avoid floating-point precision loss. Fractional digits must not exceed the selected asset scale.',
  Asset: 'The asset code being transferred (e.g. XLM, USDC).',
});
