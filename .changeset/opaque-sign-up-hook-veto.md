---
"better-auth": patch
---

Opaque email sign-up (when `requireEmailVerification` is enabled or `autoSignIn` is `false`) now returns the same 200 response as an existing email when a user or account before-create hook returns `false`, rolling back the provisional user without creating a session or sending a verification email.
