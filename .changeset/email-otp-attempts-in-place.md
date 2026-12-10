---
"better-auth": patch
---

A used email OTP can no longer become valid again after a wrong guess against it finishes. Every wrong guess now counts toward `allowedAttempts`, including guesses made at the same time, and once they are used up, every attempt returns `TOO_MANY_ATTEMPTS` until the code expires or a new code is sent. With `resendStrategy: "reuse"` and secondary storage only (`verification.storeInDatabase` not set to `true`), a resent OTP now keeps its original expiry. Set `verification.storeInDatabase: true` to extend it on resend.
