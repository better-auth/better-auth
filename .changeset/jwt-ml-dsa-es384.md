---
"better-auth": patch
"@better-auth/oauth-provider": patch
---

The JWT plugin can now sign with ML-DSA-44, ML-DSA-65, ML-DSA-87, and ES384, and OAuth provider resources accept them as `signingAlgorithm`. When the provider signs an ID token with ML-DSA, its `at_hash` uses SHAKE256 as specified by the OpenID Connect Token Hash Algorithm draft.
