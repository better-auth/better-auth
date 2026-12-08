---
"@better-auth/redis-storage": patch
---

`compareAndSet` now reports success correctly when the ioredis client is configured with `stringNumbers: true`.
