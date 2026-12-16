---
"@better-auth/core": minor
---

Remote JWKS verification in `verifyBearerToken`, `verifyAccessTokenRequest`, `verifyJwsAccessToken`, `validateToken`, and `getJwks` now uses a shared, bounded LRU remote JWKS loader that caps responses at 64 KiB, refuses HTTP redirects, requires HTTP 200 with a JSON media type, enforces a 5-second deadline covering the body read, and reserves the 30-second refetch cooldown before I/O without sharing in-flight promises across requests.

If cache eviction or clearing invalidates a pending key set, the loader retries once. If the retry is also invalidated, verification fails instead of using those keys.
