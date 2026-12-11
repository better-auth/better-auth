---
"better-auth": patch
---

Validate and encode `redirectTo` and `callbackURL` before branching on account state in `requestPasswordReset`, `signUpEmail`, and `sendVerificationEmail`, rejecting malformed UTF-16 surrogate sequences identically across existing and missing accounts (HTTP 403 via origin checks over HTTP, or HTTP 400 `INVALID_REDIRECT_URL` / `INVALID_CALLBACK_URL` on direct calls or when origin checks are disabled) instead of HTTP 500.
