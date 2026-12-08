---
"better-auth": patch
"@better-auth/core": patch
"@better-auth/redis-storage": patch
---

Keep secondary-storage sessions consistent with database updates and revocations, and honor each session's expiration when reading the cache. Redis orders bulk revocations atomically across processes and rounds positive cache TTLs up to the nearest second. Existing session payloads remain readable.
