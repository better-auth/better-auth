---
"better-auth": patch
---

Passing `disableRefresh: false` or `disableCookieCache: false` to `getSession` from the client no longer disables session refresh or the cookie cache.
