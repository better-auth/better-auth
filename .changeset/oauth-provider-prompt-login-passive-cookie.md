---
"@better-auth/core": patch
"@better-auth/oauth-provider": patch
"better-auth": patch
---

The OAuth provider keeps `prompt=login` and `max_age` in effect when a session cookie is renewed or a replacement session inherits the original sign-in time.
