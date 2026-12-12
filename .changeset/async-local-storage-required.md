---
"@better-auth/core": minor
---

Better Auth now requires `AsyncLocalStorage` only on the server. Without it, `getAsyncLocalStorage()` rejects in the `edge` and `browser` builds before any adapter or transaction callback runs.

Upgrade all copies of `@better-auth/core` together, restart your server, and check that your bundle can access `AsyncLocalStorage` (enable `nodejs_compat` for [Workers compatibility dates](https://better-auth.com/docs/guides/cloudflare#nodejs-compatibility) before `2026-08-04`).
