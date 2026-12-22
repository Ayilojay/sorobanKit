# Payment Dashboard

## Payment history URL state

The payment history view preserves its sort and filter selections in the URL query string so that the current view can be shared, bookmarked, and restored on reload.

- Supported query parameters: `sort`, `order`, `status`, `from`, and `to`.
- On load, valid values are restored from the URL. Missing, unknown, or invalid values fall back to the dashboard defaults without breaking the history view.
- User interactions with sort and filter controls update the URL in place, keeping the URL as the single source of truth for history view state.
- Account and network changes reset or revalidate history state so stale filters from a previous context are not applied to the new context.

## Cancelling stale dashboard reads on route changes

Dashboard reads (wallet data, API data, and payment history) are scoped to the route and context that requested them. When the route changes, any in-flight read from the previous route is cancelled or its result is discarded so stale data is never rendered.

- Each read is associated with the route (and account/network context) that initiated it. On route change, in-flight reads for the previous route are aborted where the transport supports cancellation, and their results are ignored if they resolve late.
- A read that resolves after its route is no longer active is discarded rather than applied to the current view, so slow responses cannot overwrite newer data.
- Failed or aborted reads from a stale route do not surface errors in the current view; only failures for the active route are reported.
- Account and network changes follow the same cancellation path, so reads from a previous account or network cannot populate the new context.
- The success path is unchanged: reads for the active route resolve and render normally, and the latest active read remains the single source of truth for the view.
- Diagnostics for cancelled or failed reads are actionable and never include credentials, signing material, private payloads, or sensitive account data.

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
