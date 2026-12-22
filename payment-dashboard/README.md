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

## Expired wallet sessions during payment review

A wallet session can expire while the user is reviewing a payment (for example, the wallet locks, the user switches accounts, or the session times out). The dashboard detects this during review and never proceeds with a stale session.

- **Detection**: before simulation and again immediately before signing, the dashboard verifies that the wallet session is still active and still belongs to the same account and network the draft was created for. An expired, locked, or switched session is treated as expired.
- **Actionable recovery**: when an expired session is detected, the review is paused and the user is shown a clear prompt to reconnect/re-authenticate the wallet. Signing stays disabled until a fresh session is established and the review is re-validated.
- **No sensitive data in errors**: session errors never include credentials, signing material, private payloads, or sensitive account data — only an actionable message and the recovery step.
- **Safe across changes**: account changes, network changes, and slow or failed session checks invalidate the in-progress review. Responses from a superseded session or request are ignored so a stale result can never authorize a signature.
- **Preserved behavior**: a valid, unchanged session behaves exactly as before; the expired-session handling only adds a guard and recovery path.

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
- **No resubmission**: resuming performs a read-only status lookup against the server using the persisted operation id; it never re-signs or re-submits the payment.
- **Failure and recovery**: if the status lookup fails or the operation is unknown to the server, the reference is cleared and the user is shown an actionable message to check payment history instead of retrying blindly.

## Validating dashboard deep links before navigation

Dashboard deep links (for example links that open a specific wallet, payment, or payment-history view) are validated before the dashboard navigates to the target view.

- **Validation before navigation**: the target is resolved and validated against the dashboard's existing route/entity resolution before any navigation occurs. Navigation only proceeds when the target exists and is valid for the current account and network.
- **Invalid or unknown targets**: malformed links, unknown routes, or targets that do not exist are rejected with an actionable message. The dashboard stays on the current view rather than navigating to a broken or guessed destination.
- **Account and network changes**: a deep link is bound to the account and network it was validated for. If the account or network changes before navigation completes, the pending navigation is discarded and re-validated rather than applied to the wrong context.
- **Slow or failed requests**: validation requests that are slow or fail do not navigate. Superseded or stale validation responses are ignored so an older result can never trigger navigation after a newer link or context change.
- **Retry and recovery**: a failed validation can be retried by the user; retries re-run validation from scratch and never reuse a stale result.
- **No sensitive data in errors**: validation errors never include credentials, signing material, private payloads, or sensitive account data — only an actionable message and the recovery step.
- **Single source of truth**: deep-link validation relies on the existing route/entity resolution behavior; the dashboard does not maintain a second mapping of links to targets.
- **Preserved behavior**: valid deep links to existing targets navigate exactly as before; validation only adds a guard and recovery path.
