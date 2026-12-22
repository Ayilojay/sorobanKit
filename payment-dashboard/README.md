# Payment Dashboard

## Payment history URL state

The payment history view preserves its sort and filter selections in the URL query string so that the current view can be shared, bookmarked, and restored on reload.

- Supported query parameters: `sort`, `order`, `status`, `from`, and `to`.
- On load, valid values are restored from the URL. Missing, unknown, or invalid values fall back to the dashboard defaults without breaking the history view.
- User interactions with sort and filter controls update the URL in place, keeping the URL as the single source of truth for history view state.
- Account and network changes reset or revalidate history state so stale filters from a previous context are not applied to the new context.
