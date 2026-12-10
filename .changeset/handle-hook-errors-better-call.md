---
"better-auth": patch
---

A throwing plugin hook or rate-limit storage no longer ends a plain Node server, and a malformed request gets a 400.

By default, errors thrown in plugin `onRequest` or `onResponse` hooks, or by rate-limit storage, now go through `onAPIError` and return an error response instead of rejecting `auth.handler`. An `APIError` keeps its status code and JSON body, and any other error returns an empty 500. With `onAPIError.throw: true`, such an error still rejects `auth.handler`. `toNodeHandler` answers 400 when it cannot build a request, passes a later failure to Express's `next` when one is given, and otherwise answers 500.

An unexpected error is now reported only through the Better Auth logger or `onAPIError.onError`. better-call no longer prints it a second time with `console.error`. With `logger.disabled: true`, unexpected errors are no longer printed at all; use `onAPIError.onError` to record them.
