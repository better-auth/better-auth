---
"better-auth": patch
---

Requests authenticated by an API key with `enableSessionForAPIKeys` no longer receive session cookies or a stored session. Before, `/update-user`, email verification and two-factor enrollment answered such a request with `session_token` and `session_data` cookies, which kept working after the key was deleted.
