---
"better-auth": patch
---

JWT signing with an explicit key ID now stops at the key's expiration instant, matching the JWKS endpoint when the grace period is zero.
