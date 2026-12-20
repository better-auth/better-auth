---
"better-auth": patch
"auth": patch
"@better-auth/drizzle-adapter": patch
---

MySQL date columns are now created as `DATETIME(3)` instead of `TIMESTAMP(3)`, so long-lived values such as session, verification, or API key expiries after 2038-01-19 no longer overflow.
