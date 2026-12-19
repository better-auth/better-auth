---
"better-auth": patch
---

By default, non-throwing client requests now resolve to `{ data: null, error }` with `status: 0` and invoke `onError` and `retry` hooks on network failures instead of rejecting with `TypeError: Failed to fetch`. Requests with `throw: true` throw `BetterFetchError` with `status: 0`, while custom `customFetchImpl` implementations and caller-initiated aborts (`AbortError` or an aborted `AbortSignal`) retain their existing behavior.
