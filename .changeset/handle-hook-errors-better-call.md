---
"better-auth": patch
---

A throwing plugin hook or rate-limit storage no longer ends a plain Node server, and a malformed request gets a 400.

Errors thrown in plugin `onRequest` or `onResponse` hooks, or in rate-limit storage, now flow through `onAPIError` and return the matching HTTP response instead of rejecting `auth.handler`. `APIError` throws keep their status code and JSON body, and unexpected errors return a 500 response with an empty body. `toNodeHandler` also answers 400 when a request cannot be built, forwards handler failures to a `next` callback when provided, and otherwise returns 500 instead of leaving an unhandled rejection.
