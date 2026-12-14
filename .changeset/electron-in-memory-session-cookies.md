---
"@better-auth/electron": patch
---

`electronClient` now keeps session-only (`expires: null`, such as `rememberMe: false`) cookies strictly in process memory so they end when the app restarts, purges previously persisted session-only cookies on startup, removes unused `local_cache` disk writes, and matches auth endpoints on parsed `URL.pathname`.

The `disableCache` option is deprecated and now has no effect because session data is kept only in process memory.
