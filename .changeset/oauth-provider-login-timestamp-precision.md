---
"@better-auth/core": patch
"@better-auth/oauth-provider": patch
"better-auth": patch
---

OAuth sign-in now satisfies `max_age=0` when the database rounds a fresh session's creation time down to whole seconds.
