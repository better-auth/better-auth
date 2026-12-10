---
"@better-auth/sso": minor
---

OIDC SSO ID token verification now uses the shared per-auth-instance bounded remote JWKS loader with a 5-minute TTL, a 30-second refetch cooldown, a 64 KiB streaming response cap, a 5-second default deadline covering request and body reads, HTTP 200 and JSON media-type checks, and redirect refusal, while continuing to enforce endpoint trust checks on every cache hit.
