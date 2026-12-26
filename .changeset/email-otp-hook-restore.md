---
"better-auth": patch
---

Email OTP verification keeps the code when `beforeEmailVerification` rejects the request or the email change cannot be completed, so the same code can be retried.
