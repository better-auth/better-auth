---
"better-auth": patch
---

Sending phone number and email OTPs no longer fails with `Model "verification" not found in schema` when verification values are stored only in secondary storage (for example Redis) with the Prisma adapter.
