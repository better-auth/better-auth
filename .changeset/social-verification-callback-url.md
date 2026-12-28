---
"better-auth": minor
"@better-auth/core": minor
---

Add an optional `verificationCallbackURL` parameter to social sign-in (`signIn.social()`) so users can be redirected to a different page after email verification than after a normal sign-in. Falls back to `callbackURL` when omitted, and is validated against `trustedOrigins` like `callbackURL`.
