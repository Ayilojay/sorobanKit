# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Primary usernames vs. aliases

A recipient can be identified by a **primary username** or by one or more **aliases**. The dashboard treats these as distinct concepts so payment behavior and recovery stay predictable.

- **Primary username**: the canonical, unique identifier for an account. It is the single source of truth for recipient identity and is what the dashboard resolves and displays as the recipient's identity. Payments addressed to a primary username always resolve to that account.
- **Aliases**: additional, non-canonical names that point to the same account. An alias is a convenience lookup only — it is not a separate account and never becomes the canonical identity. Multiple aliases may resolve to the same primary username.
- **Payment behavior**: a payment sent to an alias is credited to the account behind that alias, and the review/summary surfaces show the resolved primary username so the recipient identity is unambiguous before signing. If an alias cannot be resolved to a primary username, the payment is blocked with an actionable error rather than guessed.
- **Recovery implications**: recovery and account restoration always operate on the primary username. Aliases cannot be used to recover an account, and removing or reassigning an alias does not affect the account's primary username or its payment history. Users should keep their primary username available for recovery.
- **Consistency**: the dashboard does not maintain a second mapping of aliases to accounts; it relies on the existing username/alias resolution behavior. Assumption for clients and operators: alias resolution is performed by the backend, and the dashboard only displays the resolved primary username.

## Deployment path configuration

The dashboard's asset base path is controlled by the `VITE_BASE_PATH` environment variable, which is passed to Vite's `base` option in `vite.config.js`.

- **Root deployment** (default): leave `VITE_BASE_PATH` unset. Assets are served root-relative (e.g. `/assets/...`).
- **Subdirectory deployment**: set `VITE_BASE_PATH` to the subdirectory path, including leading and trailing slashes (e.g. `/app/`). Assets are then prefixed accordingly (e.g. `/app/assets/...`).

Example:

```bash
# Build for deployment at https://example.com/app/
VITE_BASE_PATH=/app/ npm run build
```

You can also set `VITE_BASE_PATH` in a local `.env` file (see `.env.example`). The same build can be deployed at any path by rebuilding with the appropriate value.

## Network safety for signing

The dashboard refuses to simulate or sign a transaction when the connected wallet's network does not match the application's configured network, or when either network is unknown.

- The provider network and passphrase are re-verified immediately before a transaction is built and signed.
- Any detected network change invalidates existing drafts, so a draft created on one network can never be signed on another.
- Simulation and signing are blocked (with a clear error) for unknown or mismatched networks.

## Pre-sign simulation review

Before any signature is requested, the dashboard runs a transaction simulation and shows a review panel with the results.

- **Simulation status**: the panel shows whether the simulation succeeded or failed. Signing is only enabled after a successful simulation of the current transaction.
- **Fee estimate**: the estimated fee is displayed and explicitly labeled as an estimate / non-final. The actual fee may differ once the transaction is submitted.
- **Actionable failures**: when the simulation fails, the panel surfaces the failure reason and any actionable details so the user can correct the transaction before signing.
- **Stale-result protection**: simulation results are bound to the specific transaction (via a fingerprint of the transaction parameters/hash). If the transaction changes after a simulation, the previous result is invalidated and cannot be used to authorize the new transaction — a fresh simulation is required.

## Full destination context before signature

Before a signature is requested, the review surface shows the complete destination context so the user can confirm where funds are going.

- **What is shown**: the resolved recipient identity (primary username, with the alias used for lookup when applicable), the destination account/address, the network, and the amount and asset being sent. The same context is presented on mobile and desktop.
- **Single source of truth**: the destination context is derived from the same resolved payment draft used for simulation and signing — the dashboard does not maintain a second mapping or re-resolve the recipient for display.
- **Boundary and invalid input**: if the recipient cannot be resolved to a primary username, or the destination address/network is missing or malformed, signing is blocked and an actionable error is shown instead of a partial or guessed destination.
- **Failure and recovery**: if the destination context cannot be loaded or becomes stale (for example after a network change or draft edit), the review is invalidated and the user must refresh the context before signing. Errors never include credentials, signing material, or private payloads.

## Resuming pending payments after reload

If the page is reloaded while a payment is in flight, the dashboard restores progress by resuming a server-side status lookup rather than resubmitting the payment.

- **Versioned reference only**: the dashboard persists only a small, versioned operation reference (an operation id plus a schema version) — never the full payment payload, amounts, or signing material.
- **Bound to account and network**: the persisted reference is stored together with the account and network it was created for. On reload it is only resumed when the currently connected account and network match; otherwise it is discarded.
- **No resubmission**: resuming performs a read-only status lookup against the server using the stored reference. The payment is never re-sent on reload.
- **Cleared on completion or mismatch**: the reference is removed once the operation reaches a terminal state (success or failure), or when it is invalid, unreadable, or does not match the current account/network.

## Payment failure recovery actions

When a payment fails, the dashboard makes the financial state, recipient identity, and available recovery choices explicit so users know exactly what happened and what they can do next. The same information and actions are presented on mobile and desktop.

- **What is shown**: the failure surface displays the payment's financial state (failed, with the amount and asset that were attempted), the resolved recipient identity (primary username, plus the alias used for lookup when applicable), and the network. This context is derived from the same resolved payment draft used for simulation and signing — the dashboard does not maintain a second mapping or re-resolve the recipient for display.
- **Recovery choices**: each failure offers only the actions that are valid for that failure, clearly labeled and explained:
  - **Retry**: re-attempts the payment using the existing draft. Retry is only offered when the failure is transient (for example a network or simulation error) and the draft is still valid for the current account and network. Retrying never re-signs a stale draft; if the draft was invalidated (for example by a network change or edit), the user is prompted to review and re-simulate first.
  - **Review and edit**: returns to the payment form with the draft preserved so the user can correct the cause of the failure (for example an insufficient balance or an invalid destination).
  - **Dismiss**: clears the failure state without resubmitting. The payment is not retried automatically.
- **Boundary and invalid input**: if the recipient cannot be resolved to a primary username, or the destination address/network is missing or malformed, the failure is shown with an actionable error and retry is not offered until the input is corrected.
- **Failure and recovery**: if the failure details cannot be loaded, the dashboard shows a generic, actionable message and offers a refresh rather than guessing the outcome. Errors and diagnostics never include credentials, signing material, private payloads, or sensitive account data.
- **No automatic resubmission**: a failed payment is never retried automatically on reload or reconnect; recovery always requires an explicit user action.

## Dashboard summary layout

Users can choose how the dashboard summary is laid out. The choice is a display-only preference and never changes payment data or signing behavior.

- **Layouts**: `cards` (default) shows the summary as a grid of cards; `compact` shows a dense single-column list for small screens or quick scanning. Both layouts present the same financial state, recipient identity, and recovery choices.
- **Selection**: the layout is chosen from the summary header control and applies immediately on mobile and desktop.
- **Persistence**: the explicit choice is stored in `localStorage` under a versioned key and restored on reload. If the stored value is missing, unreadable, or not a known layout, the dashboard falls back to the default (`cards`) and clears the invalid entry.
- **No sensitive data**: only the layout identifier is persisted — never balances, recipient details, or payment payloads.

Validation:

```bash
npm run test -- --run src/dashboard
npm run lint
npm run build
```

## Sticky payment summary on long mobile forms

Long payment forms keep a compact payment summary visible while

/* … truncated 1962 chars — edit only what you need near the top … */
