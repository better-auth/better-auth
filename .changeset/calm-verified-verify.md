---
"better-auth": patch
---

Email OTP `verifyEmail` no longer signs in or re-verifies an account whose email is already verified. Use `signIn.emailOtp` to sign in with a code.
