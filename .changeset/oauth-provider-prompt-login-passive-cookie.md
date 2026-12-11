---
"@better-auth/oauth-provider": patch
"better-auth": patch
---

The OAuth provider now requires a new sign-in to complete `prompt=login`, including when the server refreshes a session cookie during secret rotation.
