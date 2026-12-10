---
"@better-auth/redis-storage": patch
---

`redisStorage` now rounds a fractional TTL up to the next whole second instead of failing with a Redis error, and rejects a non-finite TTL such as `NaN` with a `TypeError`. A TTL of zero or less still stores the value without an expiry.
