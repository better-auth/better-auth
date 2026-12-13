---
"better-auth": patch
---

Sessions cached in secondary storage are no longer accepted after their expiration time. With `storeSessionInDatabase`, a missing or expired cache entry falls back to the database. Cache lifetimes round up to the next whole second, so an entry never expires before its session.
