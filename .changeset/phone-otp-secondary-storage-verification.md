---
"better-auth": patch
---

Phone number and email OTP send no longer fail with `Model "verification" not found in schema` when verification values are stored only in secondary storage (for example Redis) with the Prisma adapter.
