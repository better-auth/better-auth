---
"@better-auth/electron": patch
---

`GET /electron/init-oauth-proxy` now invokes social sign-in in-process with only `user-agent` and `accept-language` headers instead of self-fetching over HTTP with ambient request headers.
