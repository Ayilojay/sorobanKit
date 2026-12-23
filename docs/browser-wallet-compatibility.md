# Browser and Wallet Compatibility Matrix

This document is the canonical source of truth for supported browsers, viewports, and Stellar wallets in the payment dashboard. It is derived from the actual frontend integration and must be kept in sync with `payment-dashboard/package.json`, `payment-dashboard/playwright.config.js`, `payment-dashboard/src/api/client.ts`, and `payment-dashboard/src/views/HelpPage.jsx`.

## Supported Browsers

The dashboard is a Vite-built single-page application with a service worker (PWA) and offline read-only support. Supported browsers are those that satisfy the following baseline:

- ES2020+ JavaScript (optional chaining, nullish coalescing, `Promise.allSettled`)
- Native `fetch`, `AbortController`, and `URL` APIs
- Service Worker and Cache Storage APIs (required for offline read-only mode)
- `localStorage` and `sessionStorage`

| Browser | Minimum version | PWA / offline read-only | Notes |
| --- | --- | --- | --- |
| Google Chrome | 90 | Supported | Reference browser for automated tests (Playwright `chromium`). |
| Microsoft Edge | 90 | Supported | Chromium-based; same behavior as Chrome. |
| Mozilla Firefox | 90 | Supported | Service worker support required for offline mode. |
| Safari (macOS) | 15 | Supported | Service worker and Cache Storage supported. |
| Safari (iOS) | 15 | Supported | Install-to-home-screen recommended for reliable offline caching. |
| Chrome for Android | 90 | Supported | Install-to-home-screen recommended for reliable offline caching. |

### Unsupported / degraded environments

- **Internet Explorer**: not supported.
- **Browsers without Service Worker support**: the app still loads and functions online, but offline read-only mode is unavailable. Mutations while offline fail with `OfflineMutationError` (see below).
- **Private/incognito modes**: storage and cache may be cleared on exit; offline data is not guaranteed to persist.

## Supported Viewports

Playwright projects in `payment-dashboard/playwright.config.js` define the canonical viewport matrix. Tests run with a fixed locale (`en-US`) and timezone (`UTC`) for deterministic output.

| Project | Device class | Viewport (W × H) | Notes |
| --- | --- | --- | --- |
| `mobile` | Phone | 375 × 812 | Smallest supported layout. |
| `tablet` | Tablet | 768 × 1024 | Intermediate layout. |
| `desktop` | Desktop | 1440 × 900 | Reference layout. |

Layouts below 375 px wide are not supported.

## Supported Stellar Wallets

Wallet integration uses `@creit.tech/stellar-wallets-kit` with `@stellar/freighter-api` as the primary Freighter adapter, and `@stellar/stellar-sdk` for transaction building and signing payloads.

| Wallet | Integration | Detection | Notes |
| --- | --- | --- | --- |
| Freighter (browser extension) | `@stellar/freighter-api` + Stellar Wallets Kit | Extension injected into the page; detected via Freighter API availability. | Primary supported wallet. |
| Wallets exposed by Stellar Wallets Kit | `@creit.tech/stellar-wallets-kit` | Kit module list and per-wallet availability checks. | Includes wallets the kit supports (e.g., extension and mobile wallets). Availability depends on the kit version pinned in `package.json`. |

### Wallet detection and fallback behavior

1. On load, the app attempts to detect an available wallet through Stellar Wallets Kit and the Freighter API.
2. If a wallet is detected, the user can connect and sign transactions.
3. If **no wallet is available**:
   - The connect action is disabled and an actionable message explains that a supported Stellar wallet (such as Freighter) must be installed.
   - Read-only views remain usable; signing and mutation actions are blocked.
4. If a wallet is detected but the user **rejects** a connection or signature request, the app surfaces the rejection without exposing sensitive data and leaves the session unauthenticated.
5. Wallet errors are reported with actionable messages and never include private keys, signing material, or full payloads.

### Known limitations

- Wallet availability is environment-specific: extension wallets require a desktop browser; mobile browsers may require a wallet's in-app browser or WalletConnect-style flow supported by the kit.
- Offline mode is **read-only**. Mutations attempted while offline throw `OfflineMutationError`; the UI surfaces this and does not queue mutations for later replay.
- Freshness metadata returned by `payment-dashboard/src/api/client.ts` indicates how stale cached data is; offline views display this metadata so operators can judge data age.
- Automated wallet tests use mocked wallet providers; real-wallet behavior can vary by extension version.

## Offline and Freshness Behavior

- The service worker (via `vite-plugin-pwa` / `workbox-window`) caches read responses for offline use.
- When offline, reads are served from cache and annotated with freshness metadata.
- Writes while offline fail fast with `OfflineMutationError`; no silent retry or queuing occurs.
- The Help page (`payment-dashboard/src/views/HelpPage.jsx`) documents these behaviors and links back to this matrix.

## Keeping This Matrix Accurate

This document must be updated whenever any of the following change:

- `payment-dashboard/package.json` wallet or PWA dependencies
- `payment-dashboard/playwright.config.js` projects or viewports
- `payment-dashboard/src/api/client.ts` offline/freshness behavior
- `payment-dashboard/src/views/HelpPage.jsx` help content

An automated test asserts that the matrix entries match the configured Playwright projects and the wallet packages declared in `payment-dashboard/package.json`.
## Large-text and browser-zoom behavior

The dashboard supports WCAG 1.4.4 (Resize Text, AA) and 1.4.10 (Reflow, AAA):

- At 200% browser zoom, all payment form controls, the balance panel, status messages, confirmation dialogs, and navigation remain usable with no horizontal scrolling required at a 1280 px viewport.
- At 400% browser zoom (effective ~320 px viewport), the layout reflows to a single-column view. No content is clipped or hidden.
- Financial amounts and account addresses use `overflow-wrap: break-word` to prevent long strings from overflowing their containers.
- Interactive elements (`button`, `input`) use `min-height` rather than fixed heights so they grow with system font size increases up to 2×.
- The confirmation dialog is capped to `min(90vw, 480px)` wide and `90vh` tall; it scrolls vertically rather than overflowing off-screen at zoom.

### Assumptions for operators

- These layout rules apply to the default theme. Custom operator themes that override CSS custom properties (e.g. `--ink`, `--surface`) should retain `min-height` on interactive elements and `overflow-wrap: break-word` on amount/address elements.
- RTL text direction does not break the layout structurally but is not fully localized in this release.
- The 480 px single-column breakpoint is effective width, not device width; at 200% zoom on a 1280 px display the effective viewport is 640 px, which remains two-column. At 400% zoom (effective 320 px) the single-column reflow applies.
