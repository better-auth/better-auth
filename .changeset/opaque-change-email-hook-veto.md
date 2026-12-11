---
"better-auth": patch
---

Immediate `changeEmail` (`updateEmailWithoutVerification`) now returns the same `{ status: true }` response when a `user.update.before` database hook vetoes or suppresses the email change, without refreshing the session cookie or sending a verification email.
