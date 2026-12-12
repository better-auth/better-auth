---
"@better-auth/core": minor
---

Better Auth now requires runtime support for `AsyncLocalStorage` to isolate concurrent server requests. The `edge` and `browser` builds of `getAsyncLocalStorage()` reject calls when storage is unavailable. Adapter and transaction callbacks no longer run when context initialization fails. The browser auth client does not require this API.
