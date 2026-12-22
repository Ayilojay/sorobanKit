# Payment Dashboard

The payment dashboard is a React + Vite single-page application for connecting a wallet, reviewing and simulating payments, and tracking payment history. It is built with Vite and linted with ESLint.

For reproducible local test setup and the full list of test commands for this workspace, see [docs/local-test-setup.md](docs/local-test-setup.md).

## Browser and wallet compatibility

Supported browsers and wallets are documented in the canonical compatibility matrix at [docs/browser-wallet-compatibility.md](docs/browser-wallet-compatibility.md). That document is the single source of truth for compatibility; this README does not duplicate its contents.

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

## Advanced payment options

The payment form uses progressive disclosure for advanced payment options. The
network, asset contract, fee, and failure recovery guidance stay hidden behind
a collapsed **Show advanced payment options** control (`aria-expanded`), so the
main flow keeps only recipient and amount visible on mobile and desktop. The
panel opens in place without changing the payment flow or the submitted
contract arguments, and closes again with **Hide advanced payment options**.

## Sharing payment receipts

Each payment receipt in the payment history view exposes a browser share action so a receipt can be shared through the platform share sheet.

- The share action uses the Web Share API (`navigator.share`) when available and shares a receipt summary (payment reference, amount, asset, status, and timestamp) for the currently selected account and network.
- When the Web Share API is unavailable, the action falls back to copying the receipt summary to the clipboard and surfaces a confirmation message; if copying also fails, an actionable error is shown.
- Cancelling the share sheet (`AbortError`) is treated as a no-op and does not surface an error.
- The share action is disabled while the receipt data is loading or has failed, and any in-flight share is discarded on account or network changes so stale receipt data from a previous context is never shared.
- Shared content and diagnostics never include credentials, signing material, private payloads, or sensitive account data.

## Header account and network status summary

The dashboard header shows a compact account and network status summary so the current financial context is always visible on mobile and desktop.

- The summary identifies the selected account (display name and a shortened, non-sensitive account reference) and the active network, and is derived from the same account/network state used by the rest of the dashboard rather than a separate copy.
- States are explicit and mutually exclusive:
  - **Loading**: a placeholder is shown while account or network details are being fetched; actions that depend on the summary are disabled until it resolves.
  - **Online / healthy**: account and network are shown with a neutral status indicator.
  - **Offline**: shown when the browser reports no connectivity or the status request fails with a network error; the summary explains that data may be stale and offers a retry.
  - **Degraded**: shown when the status request succeeds but reports partial availability (for example, a delayed or read-only network); the summary names the affected capability and offers a retry.
  - **Error**: shown when the status request fails for any other reason; the summary shows an actionable message and a retry action, and never renders raw error payloads.
- Retrying re-requests the status without discarding the last known good account/network selection; repeated failures keep the error state and remain retryable.
- Account and network changes update the summary immediately and discard any in-flight status request from the previous context so stale status cannot be shown for the new context.
- The summary is exposed to assistive technology as a labelled status region, and its state is conveyed by text and icon in addition to color.
- Diagnostics never include credentials, signing material, private payloads, or sensitive account data.

## Compact view for dense payment tables

The payment history table offers a compact density option for users who need to scan many rows at once.

- A density toggle switches the table between the default (comfortable) and compact views. Compact mode reduces row padding and vertical spacing while keeping every column, the sort controls, and the receipt share action available.
- The selected density is persisted in local storage under a dashboard-owned key and restored on reload; if storage is unavailable or contains an invalid value, the table falls back to the default density without breaking the history view.
- Density is a presentation preference only: it does not change the URL state, the filtered result set, or the CSV export.
- The toggle exposes its pressed state to assistive technology and has an accessible label.

## Analytics chart text alternatives

Analytics charts provide text alternatives so the information they convey is available to screen reader users and when charts cannot be rendered.

- Each chart has an accessible name and a text summary describing the metric, time range, and key values (for example, totals, peaks, and trends).
- The underlying data is also available as an accessible table or list alternative that is reachable by keyboard and screen reader, and is not hidden from assistive technology.
- When a chart has no data or fails to load, the text alternative states that clearly and offers a retry where applicable, instead of rendering an empty graphic.
- Text alternatives never include credentials, signing material, private payloads, or sensitive account data.

## Color-vision-safe status palette

Status indicators across the dashboard (payment statuses, header summary states, and chart annotations) use a color-vision-safe palette.

- Statuses are never conveyed by color alone: every status pairs its color with a distinct icon and a text label, and the label is the primary carrier of meaning.
- The palette uses hues and lightness steps chosen to remain distinguishable under common color-vision deficiencies (including deuteranopia and protanopia), with status colors separated by lightness as well as hue.
- Text and icons placed on status backgrounds meet WCAG 2.1 AA contrast (at least 4.5:1 for normal text and 3:1 for large text and non-text indicators); status colors are not used as the sole background for body text.
- Status colors are defined once in the dashboard theme tokens and reused by components, so the palette has a single source of truth.
