---
"@better-auth/oauth-provider": patch
---

Add `signedQueryExpiresIn` to give users more time to finish login and consent without extending the authorization code lifetime. It defaults to `codeExpiresIn`.
