---
"better-auth": patch
---

Cookie cache payloads for `rememberMe: false` sessions now expire after `session.cookieCache.maxAge`, like remembered sessions, instead of a fixed 60 seconds (`compact`) or 5 minutes (`jwt` and `jwe`).
