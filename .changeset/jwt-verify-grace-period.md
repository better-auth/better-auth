---
"better-auth": patch
---

Enforce `jwks.gracePeriod` in `verifyJWT` and `verifyCookieCacheJWT` so tokens signed by rotated keys past their grace period are rejected consistently with `GET /jwks`.
