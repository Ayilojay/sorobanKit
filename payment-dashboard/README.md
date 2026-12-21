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

## Asset identity in selectors

Asset selectors (wallets, API data, and payment history) identify an asset by its full **asset identity** rather than by ticker alone. A ticker is not unique: the same code can exist as a native asset and as multiple issued assets from different issuers.

- **Identity**: an asset is identified by its code plus its issuer, with the native asset distinguished from issued assets (the native asset has no issuer). Two assets with the same ticker but different issuers are treated as different assets everywhere in the dashboard.
- **Selectors**: wallet balances, API responses, and payment history entries are matched and grouped by asset identity. Selecting or displaying an asset never falls back to ticker-only matching, so an issued asset is never confused with the native asset or with another issuer's asset of the same code.
- **Account and network changes**: selectors are re-evaluated against the currently connected account and network. A selection made on one account or network is not carried over to another; if the previously selected asset identity is not present on the new account/network, the selection is cleared rather than silently mapped to a same-ticker asset.
- **Slow or failed requests**: while asset data is loading or when a request fails, selectors do not guess an identity from a partial or stale response. Failed lookups surface an actionable error and leave the selection unset until a successful response provides the full identity.
- **Invalid input**: entries missing a code, or issued entries missing an issuer, are treated as invalid and are not matched by ticker alone.
- **Consistency**: the dashboard derives asset identity from the existing asset data returned by the API and does not maintain a second ticker-to-asset mapping. Assumption for clients and operators: API responses include the issuer (or native marker) needed to construct the full asset identity.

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

## First-payment guided onboarding flow

The dashboard guides a user through their first payment with a step-by-step flow that makes financial state, recipient identity, and recovery choices explicit before any signature is requested.

- **Steps**: the flow walks the user through selecting the asset and amount, confirming the recipient identity, reviewing the destination context and simulation result, and choosing a recovery option before signing.
- **Financial state**: each step shows the current balance and the effect of the payment so the user can see what will remain after the payment completes.
- **Recipient identity**: the resolved primary username (and the alias used for lookup, when applicable) is shown at every step where the recipient matters, so the user always knows who is being paid.
- **Recovery choices**: before signing, the user is presented with explicit recovery options (for example, keeping the primary username available for account recovery) and must acknowledge them.
- **Boundary and failure behavior**: if any step cannot be completed (for example, the recipient cannot be resolved or the simulation fails), the flow stops at that step with an actionable error and does not allow signing to proceed. Errors never include credentials, signing material, or private payloads.
- **Consistency**: the onboarding flow uses the same resolved payment draft, destination context, and simulation results as the rest of the dashboard; it does not maintain a second source of truth.

## Dashboard summary grouped by actionable payment state

The dashboard summary groups payment items by their **actionable payment state** so users can immediately see what needs attention and what recovery choices are available.

- **Grouping**: summary items are grouped by actionable payment state (for example, payments that need action, payments in progress, and completed payments) rather than by raw status codes or a flat list. Each group is labeled with the action the user can take.
- **Financial state**: each group shows the relevant financial state (amount and asset identity) so the user understands the money involved without opening every item.
- **Recipient identity**: each item shows the resolved primary username (with the alias used for lookup when applicable) so the recipient is unambiguous.
- **Recovery choices**: groups that require action surface the available recovery choices (for example, retrying a failed payment or refreshing stale context) directly in the summary, so the user knows how to proceed.
- **Mobile and desktop**: the grouped summary presents the same information and actions on mobile and desktop; groups collapse/expand without hiding the actionable state.
- **Boundary and failure behavior**: items whose state cannot be determined are not silently dropped or guessed into a group; they are surfaced with an actionable error so the user can resolve them. Errors never include credentials, signing material, or private payloads.
- **Consistency**: the grouped summary is derived from the same payment data used elsewhere in the dashboard and does not maintain a second source of truth.
