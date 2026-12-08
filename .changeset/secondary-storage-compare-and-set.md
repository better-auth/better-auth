---
"@better-auth/core": patch
"better-auth": patch
---

Added an optional `compareAndSet` method to `SecondaryStorage`. A store that implements it keeps revoking all of a user's sessions consistent across server instances that share the store. Stores without it keep working, with those revocations ordered within each instance.
