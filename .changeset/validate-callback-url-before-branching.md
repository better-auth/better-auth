---
"better-auth": patch
---

Validate and encode `redirectTo` and `callbackURL` before branching on account state in `requestPasswordReset`, `signUpEmail`, and `sendVerificationEmail`, returning HTTP 400 (`INVALID_REDIRECT_URL` or `INVALID_CALLBACK_URL`) instead of HTTP 500 on malformed UTF-16 surrogate sequences.
