---
"better-auth": patch
---

`getCookieCache` now reads `BETTER_AUTH_SECRETS` and accepts a `secrets` option. Previously it threw when only `BETTER_AUTH_SECRETS` was set, and with both `BETTER_AUTH_SECRETS` and `BETTER_AUTH_SECRET` set it rejected every cache. Like `betterAuth()`, it also falls back to `AUTH_SECRET` when neither `secret` nor `BETTER_AUTH_SECRET` is set.
