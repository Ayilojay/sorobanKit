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
 * Asset identity used by selectors (issue #540):
 *
 * A ticker alone is not a unique asset identifier: the same ticker can be
 * issued by different issuers, and the native asset has no issuer. Selectors
 * for wallets, API data, and payment history must match on the full asset
 * identity rather than on the ticker string alone.
 *
 * - `code` is the asset ticker (e.g. `XLM`, `USDC`).
 * - `issuer` is the issuing account for non-native assets. It is `undefined`
 *   for the native asset, which is distinguished by `native: true`.
 * - `native` explicitly marks the network's native asset so it can never be
 *   confused with an issued asset that happens to share the same code.
 *
 * This type is the single source of truth for asset identity; clients should
 * derive selector keys from it (see `assetIdentityKey`) instead of comparing
 * tickers directly.
 */
export interface AssetIdentity {
  /** Asset ticker, e.g. `XLM` or `USDC`. */
  code: string;
  /** Issuing account for non-native assets; omitted for the native asset. */
  issuer?: string;
  /** True only for the network's native asset. */
  native: boolean;
}

/**
 * Stable, comparable key for an `AssetIdentity`. Selectors should key on this
 * value rather than on `code` alone so that assets sharing a ticker but issued
 * by different issuers (or the native asset) never collide.
 */
export function assetIdentityKey(asset: AssetIdentity): string {
  if (asset.native) {
    return `native:${asset.code}`;
  }
  return `${asset.code}:${asset.issuer ?? ''}`;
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
  /** Asset identity for the payment; selectors must match on identity, not ticker alone. */
  asset: AssetIdentity;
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
 * Actionable payment states used to group the dashboard summary (issue #543):
 *
 * The dashboard summary groups payment items by the action a user can take
 * next, rather than by raw status strings. Each state maps to a clear
 * financial meaning and a set of recovery choices so the summary stays
 * actionable on both mobile and desktop.
 *
 * - `action_required` — the payment needs user input or confirmation before
 *   it can proceed (e.g. missing destination context or signature).
 * - `pending` — the payment has been submitted and is awaiting network
 *   confirmation; no user action is required yet.
 * - `recoverable` — the payment failed in a way the user can retry or recover
 *   from using the provided recovery choices.
 * - `completed` — the payment settled successfully; no further action.
 * - `failed` — the payment failed terminally and cannot be retried without
 *   starting a new payment.
 */
export type ActionablePaymentState =
  | 'action_required'
  | 'pending'
  | 'recoverable'
  | 'completed'
  | 'failed';

/**
 * A single payment item rendered in the grouped dashboard summary. It carries
 * the recipient identity, financial state, and recovery choices so the
 * summary can present them unambiguously without becoming a second source of
 * truth.
 */
export interface DashboardSummaryItem {
  /** Stable identifier for the payment item. */
  id: string;
  /** Actionable state used to group this item in the summary. */
  state: ActionablePaymentState;
  /** Resolved recipient identity for the payment. */
  recipient: UsernameIdentity;
  /** Amount as a decimal string to avoid precision loss. */
  amount: string;
  /** Asset identity for the payment; match on identity, not ticker alone. */
  asset: AssetIdentity;
  /** Recovery choices available for this item, if any. */
  recovery: RecoveryChoice[];
  /** Actionable, user-safe message describing the current state. */
  message?: string;
}

/**
 * A group of dashboard summary items sharing the same actionable payment
 * state. Groups are ordered by actionability so the most urgent states appear
 * first on both mobile and desktop.
 */
export interface DashboardSummaryGroup {
  /** Actionable state shared by every item in this group. */
  state: ActionablePaymentState;
  /** User-facing label for the group. */
  label: string;
  /** Items in this group, preserving their relative order. */
  items: DashboardSummaryItem[];
}

/**
 * Grouped dashboard summary (issue #543). `groups` contains only non-empty
 * groups, ordered by actionability, and `total` is the number of items across
 * all groups. Clients render `groups` directly so financial state, recipient
 * identity, and recovery choices stay clear on mobile and desktop.
 */
export interface DashboardSummary {
  /** Non-empty groups ordered by actionability. */
  groups: DashboardSummaryGroup[];
  /** Total number of items across all groups. */
  total: number;
}

/**
 * Presentation metadata for each actionable payment state, in the order
 * groups should be rendered. Kept here so clients do not duplicate labels or
 * ordering rules.
 */
export const ACTIONABLE_PAYMENT_STATE_ORDER: ActionablePaymentState[] = [
  'action_required',
  'recoverable',
  'pending',
  'failed',
  'completed',
];

/** User-facing labels for each actionable payment state. */
export const ACTIONABLE_PAYMENT_STATE_LABELS: Record<ActionablePaymentState, string> = {
  action_required: 'Action required',
  recoverable: 'Needs recovery',
  pending: 'Pending',
  failed: 'Failed',
  completed: 'Completed',
};

/**
 * Group dashboard summary items by actionable payment state (issue #543).
 *
 * Items are bucketed by `state`, empty groups are omitted, and groups are
 * ordered by `ACTIONABLE_PAYMENT_STATE_ORDER` so the most actionable states
 * appear first. Item order within each group is preserved. This is a pure
 * presentation helper over the existing items and does not introduce a second
 * source of truth.
 */
export function groupDashboardSummary(
  items: DashboardSummaryItem[],
): DashboardSummary {
  const buckets = new Map<ActionablePaymentState, DashboardSummaryItem[]>();
  for (const item of items) {
    const bucket = buckets.get(item.state);
    if (bucket) {
      bucket.push(item);
    } else {
      buckets.set(item.state, [item]);
    }
  }

  const groups: DashboardSummaryGroup[] = [];
  for (const state of ACTIONABLE_PAYMENT_STATE_ORDER) {
    const bucket = buckets.get(state);
    if (bucket && bucket.length > 0) {
      groups.push({
        state,
        label: ACTIONABLE_PAYMENT_STATE_LABELS[state],
        items: bucket,
      });
    }
  }

  return { groups, total: items.length };
}
