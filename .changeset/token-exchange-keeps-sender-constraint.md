---
"@better-auth/oauth-provider": minor
---

A resource server that exchanges another client's sender-constrained token, such as a DPoP-bound one, now receives a token bound to its own DPoP proof or `confirmation`, and the exchange fails with `invalid_dpop_proof` without either. Set `allowBearerDowngrade: true` on `oauthTokenExchange()` to keep issuing bearer tokens for these exchanges.
