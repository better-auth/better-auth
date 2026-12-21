---
"@better-auth/oauth-provider": patch
---

With `oauthTokenExchange()`, a client that exchanges its own DPoP-bound access token must now prove the same key, as it does for a refresh. It sends a DPoP proof signed by that key, or its `clientAuthentication` strategy returns that key as `confirmation`. The exchanged token stays bound to that key, and a request that omits that key or proves a different one fails with `invalid_dpop_proof`.

DPoP checks on an exchange now run before `allowExchange`. A request that fails them never reaches your policy.
