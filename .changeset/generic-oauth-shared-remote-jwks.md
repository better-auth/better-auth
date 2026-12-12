---
"better-auth": minor
---

Generic OAuth ID token verification now uses the shared per-auth-instance bounded remote JWKS loader with a 5-minute TTL, header-partitioned cache keys, a 30-second refetch cooldown, redirect refusal, a 64 KiB streaming response cap, and HTTP 200 and JSON media-type checks.
