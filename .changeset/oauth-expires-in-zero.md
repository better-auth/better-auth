---
"@better-auth/core": patch
---

OAuth token responses with `expires_in: 0` or `refresh_token_expires_in: 0` now record an expiry instead of treating the token as non-expiring.
