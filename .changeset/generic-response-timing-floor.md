---
"better-auth": patch
---

Enforce a shared 500ms minimum response duration across generic-response authentication flows (`requestPasswordReset`, generic `signUpEmail`, unauthenticated `sendVerificationEmail`, and generic email OTP send endpoints), normalize generic sign-up responses across adapters, and return the generic response when `user.create.before` vetoes or a concurrent duplicate-email sign-up races.
