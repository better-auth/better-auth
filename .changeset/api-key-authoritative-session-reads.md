---
"@better-auth/api-key": patch
---

API key management routes (`/api-key/delete`, `/api-key/get`, `/api-key/list`, `/api-key/create`, and `/api-key/update`) now use authoritative session reads (`sensitiveSessionMiddleware` and `getAuthoritativeSessionFromCtx`), preventing revoked sessions cached in cookies or primed by earlier hooks from creating, reading, updating, or deleting API keys while preserving stateless cookie-only sessions.
