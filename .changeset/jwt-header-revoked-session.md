---
"better-auth": patch
---

`getSession` no longer attaches the `set-auth-jwt` header when it answers from the cookie cache for a session that was revoked in the database or secondary storage. The cached session is still returned.
