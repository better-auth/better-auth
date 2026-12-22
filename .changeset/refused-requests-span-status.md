---
"@better-auth/core": patch
---

Requests refused with a 4xx `APIError`, such as one with an expired token, no longer mark OpenTelemetry spans as errors. The status code is available as `http.response.status_code`.
