---
"better-auth": patch
---

Session refreshes with `secondaryStorage` and `session.storeSessionInDatabase` enabled now update the database before refreshing secondary storage, preventing revoked sessions read from a stale replica from being recreated in secondary storage.
