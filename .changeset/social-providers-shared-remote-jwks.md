---
"@better-auth/core": minor
"better-auth": minor
---

JWKS-based social providers (Google, Apple, Amazon Cognito, Microsoft Entra ID, Facebook Limited Login, and Kakao) and Google One Tap now use the shared per-instance bounded remote JWKS loader with a 5-minute TTL, a 30-second refetch cooldown, a 64 KiB streaming response cap, HTTP 200 and JSON media-type checks, and redirect refusal.
