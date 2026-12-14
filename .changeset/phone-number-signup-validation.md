---
"better-auth": patch
---

Validate and normalize `phoneNumber` in `hooks.before` on `/sign-up/email` so non-empty values are rejected with `PHONE_NUMBER_CANNOT_BE_SET` and empty strings are dropped before sign-up branches on email existence.
