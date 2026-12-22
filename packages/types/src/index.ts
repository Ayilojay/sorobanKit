/**
 * Primary username vs. alias semantics (issue #555):
 *
 * - `primaryUsername` is the canonical, unique handle that identifies a
 *   recipient for payments. It is the single source of truth for recipient
 *   identity and is what payment routing and recovery resolve against.
 * - `aliases` are additional, non-canonical handles that also resolve to the
 *   same recipient. They are convenience identifiers only: they do not change
 *   the primary username, and removing an alias never affects the primary
 *   username or existing payment history.
 *
 * Clients and operators should treat `primaryUsername` as authoritative and
 * `aliases` as supplementary. Recovery flows always target the primary
 * username; aliases can be re-added or removed without touching it.
 */
export interface UsernameIdentity {
  /** Canonical, unique handle used for payment routing and recovery. */
  primaryUsername: string;
  /** Supplementary handles that resolve to the same recipient. */
  aliases: string[];
}

/**
 * Full destination context shown before signature (issue #557):
 *
 * Before a user signs a payment, clients must present the complete
 * destination context so the recipient, the financial state, and the
 * available recovery choices are unambiguous on both mobile and desktop.
 *
 * - `recipient` is the resolved identity (primary username plus aliases) the
 *   payment will be routed to. It is derived from `UsernameIdentity` and is
 *   never a second source of truth.
 * - `amount` and `asset` describe the financial state being authorized.
 * - `recovery` lists the recovery choices available to the user if the
 *   destination turns out to be wrong or unreachable.
 *
 * Clients should render this context in full before requesting a signature
 * and must not request a signature when the context is incomplete or invalid.
 */
export interface DestinationContext {
  /** Resolved recipient identity for the payment. */
  recipient: UsernameIdentity;
  /** Amount to be authorized, as a decimal string to avoid precision loss. */
  amount: string;
  /** Asset or currency identifier for the payment. */
  asset: string;
  /** Recovery choices available to the user before signing. */
  recovery: RecoveryChoice[];
}

/**
 * A single recovery choice presented alongside the destination context.
 * `id` is a stable identifier clients can use to select the choice; `label`
 * is user-facing copy and `description` explains the outcome.
 */
export interface RecoveryChoice {
  /** Stable identifier for the recovery choice. */
  id: string;
  /** User-facing label for the choice. */
  label: string;
  /** Explanation of what selecting this choice does. */
  description: string;
}

/**
 * Human-readable fee breakdown (issue #545):
 *
 * Payments can carry multiple fee components (e.g. network fee, service fee,
 * or a fee waiver). Rather than showing a single opaque total, clients render
 * each component as a labeled line item so users can understand how the total
 * fee was calculated before signing.
 *
 * - `label` is user-facing copy describing the component (e.g. "Network fee").
 * - `amount` is the component amount as a decimal string to avoid precision
 *   loss, matching `DestinationContext.amount`.
 * - `asset` is the asset or currency identifier for the component.
 * - `note` is optional, user-safe explanatory copy (e.g. why a fee was waived).
 *
 * `FeeBreakdown.total` is the sum of the line items and is the single source
 * of truth for the total fee; clients must not recompute or display a
 * different total. When the breakdown is unavailable or invalid, clients must
 * surface an actionable, user-safe message and must not request a signature.
 */
export interface FeeLineItem {
  /** User-facing label describing the fee component. */
  label: string;
  /** Component amount as a decimal string to avoid precision loss. */
  amount: string;
  /** Asset or currency identifier for the component. */
  asset: string;
  /** Optional, user-safe explanation for the component. */
  note?: string;
}

export interface FeeBreakdown {
  /** Individual fee components that make up the total. */
  items: FeeLineItem[];
  /** Total fee as a decimal string; sum of `items`. */
  total: string;
  /** Asset or currency identifier for the total. */
  asset: string;
}

/**
 * Payment summary visibility in long mobile forms (issue #558):
 *
 * Long payment forms on mobile can scroll the destination context out of
 * view, leaving users without a reminder of the financial state, recipient
 * identity, or recovery choices while they complete the form. Clients should
 * keep a compact payment summary visible (e.g. a sticky summary region) for
 * the duration of the form on mobile, while preserving the existing desktop
 * layout.
 *
 * The summary is a presentation of `DestinationContext` and must not become a
 * second source of truth: it renders the same `recipient`, `amount`, `asset`,
 * and `recovery` values that are used for signing. When the context is
 * incomplete or invalid, the summary must surface the same validation state
 * and must not allow signing.
 *
 * - `sticky` indicates whether the summary should remain pinned while the
 *   form scrolls (true on mobile, false on desktop by default).
 * - `collapsed` indicates whether the summary is rendered in its compact
 *   form; expanding it reveals the full destination context.
 * - `validation` carries the current validation state so the summary can
 *   surface invalid input and recovery guidance without duplicating rules.
 */
export interface PaymentSummary {
  /** Destination context rendered by the summary; single source of truth. */
  context: DestinationContext;
  /** Whether the summary stays pinned while the form scrolls. */
  sticky: boolean;
  /** Whether the summary is shown in its compact form. */
  collapsed: boolean;
  /** Current validation state of the payment form. */
  validation: PaymentSummaryValidation;
}

/**
 * Validation state surfaced by the payment summary. `status` distinguishes a
 * valid form from one with invalid input or a recoverable failure so the
 * summary can present actionable guidance without exposing sensitive data.
 */
export interface PaymentSummaryValidation {
  /** Overall validation status of the payment form. */
  status: 'valid' | 'invalid' | 'error';
  /** Actionable, user-safe message describing the current state. */
  message?: string;
  /** Recovery choices relevant to the current validation state. */
  recovery: RecoveryChoice[];
}

/**
 * Submitted vs. finalized payment states (issue #537):
 *
 * A payment moves through two distinct client-visible states that must not be
 * conflated:
 *
 * - `submitted`: the payment has been broadcast/accepted by the network (or
 *   submitted to the backend) but is not yet confirmed. It may still fail,
 *   be dropped, or be replaced. Clients must not treat a submitted payment as
 *   settled and must not present it as final in payment history.
 * - `finalized`: the payment is confirmed and irreversible. Only finalized
 *   payments are settled and may be shown as completed.
 *
 * `PaymentState` is the single source of truth for this distinction. Clients
 * should derive UI and history grouping from `state` rather than inferring
 * finality from the presence of a transaction hash or a successful submit
 * response. Transitions are monotonic: `submitted` may become `finalized` or
 * `failed`, and `finalized`/`failed` are terminal.
 */
export type PaymentState = 'submitted' | 'finalized' | 'failed';

/**
 * Client-side payment record carrying the submitted/finalized distinction.
 *
 * `submittedAt` is set when the payment is accepted for broadcast; `finalizedAt`
 * is set only once the payment is confirmed. `failureReason` is an actionable,
 * user-safe message and must never contain credentials, signing material, or
 * private payloads.
 */
export interface PaymentRecord {
  /** Stable identifier for the payment. */
  id: string;
  /** Current lifecycle state; single source of truth for finality. */
  state: PaymentState;
  /** Destination context the payment was authorized against. */
  context: DestinationContext;
  /** Human-readable fee breakdown for the payment, when available. */
  fees?: FeeBreakdown;
  /** ISO timestamp when the payment was submitted, if submitted. */
  submittedAt?: string;
  /** ISO timestamp when the payment was finalized, if finalized. */
  finalizedAt?: string;
  /** Actionable, user-safe reason when the payment failed. */
  failureReason?: string;
}
