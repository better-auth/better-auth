---
"better-auth": patch
---

A social sign-in with `requireEmailVerification` no longer fails with `email_not_verified` on the sign-in where the provider first reports an existing user's email as verified. The user previously had to sign in a second time.
