---
"better-auth": patch
---

Authorization-sensitive routes (`/token`, `/one-time-token/generate`, `/two-factor/get-totp-uri`, `/multi-session/revoke`, and `/update-user`) now read sessions from the authoritative store instead of trusting a stale cookie cache after server-side revocation, while preserving stateless cookie-only sessions.
