---
"better-auth": patch
---

When `totpOptions.algorithm` is SHA-256 or SHA-512 and a user's first TOTP code during enrollment is a valid SHA-1 code, `verifyTOTP` now fails with `TOTP_ALGORITHM_MISMATCH` instead of `INVALID_CODE`. Some authenticator apps ignore the algorithm in the TOTP URI, and this error lets apps tell users to switch authenticator apps. The SHA-1 code is still rejected, and the enrollment stays pending.
