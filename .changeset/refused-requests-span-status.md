---
"@better-auth/core": patch
---

Refused requests (4xx), such as one with an expired token, no longer mark OpenTelemetry spans as errors. The status code is available as `http.response.status_code`.
