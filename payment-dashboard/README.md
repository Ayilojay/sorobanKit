# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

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

## One-handed controls on narrow-screen payment review

On narrow (mobile) viewports the payment review surface switches to a one-handed layout so the primary actions stay within thumb reach while the financial state and recipient identity remain visible.

- **Thumb-reachable action bar**: the primary review actions (simulate, sign, and the recovery/retry action) are pinned to the bottom of the viewport on narrow screens, sized for touch, and ordered so the safe/primary action is easiest to reach. Desktop keeps the existing inline action placement.
- **Financial state and recipient identity stay in view**: the amount, asset, network, and resolved recipient identity (primary username, plus the alias used for lookup when applicable) are shown in a compact summary above the action bar, derived from the same resolved payment draft used for simulation and signing — no second source of truth.
- **Recovery choices are explicit**: when the review is blocked or stale (unresolved recipient, malformed destination, network mismatch, failed simulation, or a stale simulation result), the action bar surfaces the actionable recovery choice (e.g. refresh destination context, re-run simulation, or fix the draft) instead of a disabled sign button with no explanation.
- **Boundary and invalid input**: on very short viewports the action bar must not cover the summary; the review content scrolls above it. If the recipient or destination cannot be resolved, signing stays blocked and the actionable error is shown in the bar.
- **Failure handling**: errors shown in the one-handed bar follow the same rules as the rest of the review — actionable, and never including credentials, signing material, or private payloads.
- **Assumption for clients and operators**: the one-handed layout is a presentation-only change driven by viewport width; it does not alter the payment draft, simulation, or signing contract, and desktop behavior is unchanged.

## Active history filters as removable chips

The payment history view renders each active filter as a removable chip so users can see and clear the filters currently applied to the history query.

- **Single source of truth**: chips are derived from the same filter state used to build the history query — the dashboard does not keep a separate list of active filters.
- **Removal**: each chip has a clear/remove control that updates the existing filter state and refreshes the history results, resetting pagination to the first page.
- **Boundary cases**: when no filters are active, no chips are rendered. Multiple active filters each render their own chip. Removing the last active filter returns the history to its unfiltered state without breaking pagination or the empty-state view.
- **Invalid or stale values**: filter values that no longer match a known option are still shown as chips so they can be removed, and are never silently applied to the query.
- **Assumption for clients and operators**: this is a presentation-only change over the existing history filter state; it does not alter the history query contract.

## Resuming pending payments after reload

If the page is reloaded while a payment is in flight, the dashboard restores progress by resuming a server-side status lookup rather than resubmitt

/* … truncated 1949 chars — edit only what you need near the top … */
