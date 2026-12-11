---
"better-auth": patch
---

With `resendStrategy: "reuse"` and verification values kept only in secondary storage, a resent email OTP now keeps its original expiry, so a sign-in that uses the code during the resend can no longer make it valid again. Set `verification.storeInDatabase: true` to keep extending the expiry on resend.
