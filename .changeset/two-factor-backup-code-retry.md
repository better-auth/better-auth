---
"better-auth": patch
---

A two-factor sign-in can now be retried after backup-code verification returns 409 because another request changed the user's backup codes at the same time. Before, the retry failed with `INVALID_TWO_FACTOR_COOKIE` and the user had to sign in with their password again. The same now applies when saving the remaining backup codes throws, for example from a custom `storeBackupCodes.encrypt`.
