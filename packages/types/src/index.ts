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
 * Asset identity distinguishing assets that share the same ticker (issue #549):
 *
 * A ticker alone is not a unique asset identifier: multiple issuers, contracts,
 * or networks can publish assets under the same ticker. Clients and operators
 * must therefore identify an asset by its full identity rather than by ticker
 * alone, so users can tell apart assets with the same ticker during payment
 * tasks.
 *
 * - `ticker` is the human-facing symbol (e.g. "USDC"). It is NOT unique and
 *   must never be used on its own to select or route an asset.
 * - `issuer` identifies the issuing account/authority when the asset is issued
 *   (e.g. a Stellar issuer). Optional for native or contract-defined assets.
 * - `contract` identifies the on-chain contract/address when the asset is
 *   contract-defined. Optional for issued or native assets.
 * - `network` identifies the network the asset lives on (e.g. "mainnet",
 *   "testnet"). Required so the same ticker on different networks is distinct.
 *
 * `assetKey` is the canonical, stable disambiguating key derived from the
 * fields above. It is the single source of truth for asset identity and must
 * be used wherever assets are compared, stored, or routed. `ticker` is for
 * display only.
 */
export interface AssetIdentity {
  /** Human-facing symbol; not unique on its own. */
  ticker: string;
  /** Issuing authority for issued assets, when applicable. */
  issuer?: string;
  /** Contract/address for contract-defined assets, when applicable. */
  contract?: string;
  /** Network the asset lives on; distinguishes same ticker across networks. */
  network: string;
  /** Canonical disambiguating key derived from the fields above. */
  assetKey: string;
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
  /** Asset identity for the payment; disambiguates assets sharing a ticker. */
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
 * Payment lifecycle stages (issue #546):
 *
 * App submission and network confirmation are distinct states and must not be
 * conflated. `submitted` means the app has accepted and dispatched the
 * payment request; it does NOT mean the payment has settled. `confirmed`
 * means the network has confirmed the payment. Clients must present these
 * stages separately so users understand whether a payment is merely in flight
 * or actually settled, and must offer recovery choices appropriate to the
 * current stage.
 *
 * - `submitted` is the app-side acknowledgement; it is the single source of
 *   truth for "the app accepted this payment".
 * - `confirmed` is the network-side acknowledgement; it is the single source
 *   of truth for "the network settled this payment".
 * - `failed` indicates the payment did not complete; `recovery` lists the
 *   choices available to the user from this state.
 *
 * Clients should never render `submitted` as if it were `confirmed`, and
 * should surface `recovery` whenever the payment is not yet confirmed.
 */
export type PaymentStage = 'submitted' | 'confirmed' | 'failed';

/**
 * Payment status distinguishing app submission from network confirmation
 * (issue #546). `stage` is the authoritative lifecycle state; `submittedAt`
 * and `confirmedAt` are optional timestamps for the respective stages and
 * must not be inferred from one another. `recovery` lists the choices
 * available to the user for the current stage.
 */
export interface PaymentStatus {
  /** Authoritative lifecycle stage of the payment. */
  stage: PaymentStage;
  /** When the app accepted and dispatched the payment, if submitted. */
  submittedAt?: string;
  /** When the network confirmed the payment, if confirmed. */
  confirmedAt?: string;
  /** Actionable, user-safe message describing the current stage. */
  message?: string;
  /** Recovery choices available to the user for the current stage. */
  recovery: RecoveryChoice[];
}
