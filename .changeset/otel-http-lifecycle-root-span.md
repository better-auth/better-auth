---
"@better-auth/core": patch
"better-auth": patch
---

OpenTelemetry request spans now cover the full HTTP router lifecycle, so rate-limited (429) responses, disabled-path (404) exits, and `onRequest` / `onResponse` hooks are traced under a single root span with `http.response.status_code`.
