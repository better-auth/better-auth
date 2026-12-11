---
"better-auth": patch
---

Immediate `changeEmail` (`updateEmailWithoutVerification`) now returns `{ status: true }` when a `user.update.before` hook vetoes or suppresses the email change, without refreshing the session cookie or sending a verification email.
