---
"@better-auth/core": patch
"better-auth": patch
---

Set `session.exposeTokenInResponse: false` to keep session tokens out of JSON response bodies in apps that authenticate with the httpOnly session cookie. Direct `auth.api` calls and the bearer plugin's `set-auth-token` header still return the token.
