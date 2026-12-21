# Payment Dashboard

## Production security header verification

After every production deploy, verify that the dashboard is served with the expected security headers. Run the check against the deployed origin (never against a local build):

```bash
DASHBOARD_URL=https://dashboard.example.com npm run verify:headers
```

If no `verify:headers` script is wired up yet, the equivalent manual check is:

```bash
curl -sS -D - -o /dev/null "$DASHBOARD_URL" \
  | grep -iE '^(strict-transport-security|content-security-policy|x-content-type-options|x-frame-options|referrer-policy|permissions-policy):'
```

### Expected headers

| Header | Expected value |
| --- | --- |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` (or longer) |
| `Content-Security-Policy` | Present, non-empty, and not `unsafe-eval` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` or `SAMEORIGIN` |
| `Referrer-Policy` | `no-referrer`, `strict-origin`, or `strict-origin-when-cross-origin` |
| `Permissions-Policy` | Present and non-empty |

### Success path

All headers above are present with acceptable values on the final `200` response for the dashboard root.

### Boundary conditions

- **Redirects:** follow redirects (`curl -L`) and validate the headers on the final response, not on the `301`/`302` hop.
- **Missing headers:** treat any absent header as a failure; do not assume a proxy adds it.
- **Malformed values:** a header that is present but empty, or that contains `unsafe-eval` in the CSP, is a failure.
- **Case-insensitive names:** HTTP header names are case-insensitive; match them accordingly.

### Failure and recovery

The check must exit non-zero and print which header failed and the observed value so the operator can act. Diagnostics must never print cookies, `Authorization` headers, tokens, or response bodies.

If a header is missing or weak after deploy, roll back to the previous known-good release, then fix the header configuration at its source of truth (the dashboard's server/proxy config) and redeploy. Re-run the verification until it passes before closing the deploy.

### Assumptions

- The dashboard is served over HTTPS in production; HSTS is only meaningful there.
- Header values are set by the dashboard's own server/proxy configuration, not injected ad hoc by a CDN.
