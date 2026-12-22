# Payment Dashboard

## Payment history URL state

The payment history view preserves its sort and filter selections in the URL query string so that the current view can be shared, bookmarked, and restored on reload.

- Supported query parameters: `sort`, `order`, `status`, `from`, and `to`.
- On load, valid values are restored from the URL. Missing, unknown, or invalid values fall back to the dashboard defaults without breaking the history view.
- User interactions with sort and filter controls update the URL in place, keeping the URL as the single source of truth for history view state.
- Account and network changes reset or revalidate history state so stale filters from a previous context are not applied to the new context.

## Asset cache-control policy

The dashboard sets an explicit cache-control policy for deployed assets so that new releases are picked up immediately while hashed assets stay cached.

- **Hashed assets (`/assets/*`)**: files emitted under the assets directory are served with long-lived, immutable caching (`Cache-Control: public, max-age=31536000, immutable`). Because their filenames are content-hashed, a change to a file produces a new URL and the old URL can be cached indefinitely.
- **Entry document and SPA fallback**: `index.html` and the SPA fallback route are served with `Cache-Control: no-cache, must-revalidate` so clients always revalidate and receive the latest asset references after a deployment.
- **Assumption**: this policy relies on Vite emitting content-hashed filenames for everything under `/assets/`. The deploy script verifies this before publishing and fails visibly if an unhashed file is found under `/assets/`, since serving such a file as immutable would pin stale content.

## Exporting filtered payment history as CSV

The payment history view can export the currently filtered result set as a CSV download.

- The export reflects the active filters and sort order from the URL state, not the unfiltered dataset.
- CSV fields are escaped per RFC 4180: values containing commas, double quotes, or newlines are quoted and embedded quotes are doubled.
- When the filtered result set is empty, the export produces a header-only CSV rather than failing.
- Export is disabled while the history request is loading or has failed, so stale or partial data is never written to a file.
- Account and network changes cancel or discard any in-flight export so data from a previous account or network cannot leak into a download.
- Export errors surface an actionable message in the dashboard without exposing credentials, signing material, or private payloads.

## Sharing payment receipts

Each payment receipt in the payment history view exposes a browser share action so a receipt can be shared through the platform share sheet.

- The share action uses the Web Share API (`navigator.share`) when available and shares a receipt summary (payment reference, amount, asset, status, and timestamp) for the currently selected account and network.
- When the Web Share API is unavailable, the action falls back to copying the receipt summary to the clipboard and surfaces a confirmation message; if copying also fails, an actionable error is shown.
- Cancelling the share sheet (`AbortError`) is treated as a no-op and does not surface an error.
- The share action is disabled while the receipt data is loading or has failed, and any in-flight share is discarded on account or network changes so stale receipt data from a previous context is never shared.
- Shared content and diagnostics never include credentials, signing material, private payloads, or sensitive account data.
