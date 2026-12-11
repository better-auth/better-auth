---
"better-auth": patch
---

Validate and normalize `phoneNumber` in `hooks.before` on `/sign-up/email` so non-empty numbers are rejected with `PHONE_NUMBER_CANNOT_BE_SET` and empty strings normalize to `null` consistently for both new and existing emails in generic sign-up mode.
