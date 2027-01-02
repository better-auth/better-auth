---
"better-auth": patch
---

Use authoritative session reads in `freshSessionMiddleware` (protecting `/unlink-account`, `/list-sessions`, and other fresh-session routes) and `GET /list-accounts` so revoked browser sessions cannot unlink accounts or enumerate sessions and linked accounts from cookie cache, while preserving explicitly marked outside-store sessions and stateless signed-cookie deployments.
