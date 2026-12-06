---
"better-auth": patch
---

Added `skipStateCookieCheck` option to `oAuthProxy()` (defaulting to `true`) so deployments whose hand-back host matches the sign-in host can set `skipStateCookieCheck: false` to keep verifying the signed OAuth state cookie on proxy completion.
