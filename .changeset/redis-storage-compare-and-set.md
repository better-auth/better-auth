---
"@better-auth/redis-storage": patch
---

`redisStorage` now implements `compareAndSet`, so revoking all of a user's sessions stays consistent across server instances that share Redis.
