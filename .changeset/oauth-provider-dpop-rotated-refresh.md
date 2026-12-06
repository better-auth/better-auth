---
"@better-auth/oauth-provider": patch
---

A rotated DPoP-bound refresh token presented without a valid proof for its key now gets `invalid_dpop_proof` and no longer revokes the user's other refresh tokens for the client.
