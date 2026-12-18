---
"better-auth": patch
---

Client requests now resolve to `{ data: null, error }` with `status: 0` and invoke `onError` and `retry` hooks on network failures instead of rejecting with `TypeError: Failed to fetch`. Caller-initiated aborts (`AbortError` or an aborted `AbortSignal`) continue to reject as before.
