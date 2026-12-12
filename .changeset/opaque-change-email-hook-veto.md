---
"better-auth": patch
---

Immediate `changeEmail` (`updateEmailWithoutVerification`) now returns the same `{ status: true }` response as an already-registered email when a `user.update.before` hook vetoes or suppresses the email change, without refreshing the session cookie or sending a verification email.
