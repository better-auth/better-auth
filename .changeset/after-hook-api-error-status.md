---
"better-auth": patch
---

`APIError` responses thrown or returned from `hooks.after` now override any status code set by the endpoint handler (such as `201` or `204`) instead of keeping the handler's status on the HTTP response.
