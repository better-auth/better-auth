---
"better-auth": patch
---

The cookie cache of a session signed in with `rememberMe: false` now lasts for the configured `cookieCache.maxAge` instead of 60 seconds with the compact strategy, and refreshing it no longer turns it into a persistent cookie.
