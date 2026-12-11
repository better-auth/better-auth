---
"better-auth": patch
---

Opaque email sign-up (when `emailAndPassword.requireEmailVerification` or `emailAndPassword.autoSignIn: false` is set) now returns the same generic 200 response when a `user` or `account` `create.before` database hook returns `false`, rolling back any provisional user without creating a session or sending a verification email.
