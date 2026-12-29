---
"@better-auth/oauth-provider": patch
---

Authorization errors from `beforeAuthorization`, including pushed authorization requests, now go in the URL fragment when the request explicitly sets `response_mode=fragment`. Requests that omit `response_mode` or set `response_mode=query` still receive errors in the query.
