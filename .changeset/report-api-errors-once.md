---
"better-auth": patch
---

Unless `onAPIError.throw` is enabled, unexpected API errors are now reported once, through `onAPIError.onError` when it is set and through the Better Auth logger otherwise. Previously, better-call also printed each one with `console.error`.

With `logger.disabled: true` and no `onAPIError.onError`, unexpected errors are no longer printed at all. Set `onAPIError.onError` to record them.
