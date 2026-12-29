---
"better-auth": patch
---

Opening the verification link while signed in now updates `emailVerified` in the current session right away when `session.cookieCache` is on. Before, the session kept saying the email was not verified until the cache expired, unless `autoSignInAfterVerification` was set.
