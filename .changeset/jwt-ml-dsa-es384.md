---
"better-auth": patch
"@better-auth/oauth-provider": patch
---

The JWT plugin can now sign with ES384, ML-DSA-44, ML-DSA-65, and ML-DSA-87. OAuth provider resources accept these algorithms in `signingAlgorithm`. ML-DSA requires Web Crypto support in your runtime and publishes `AKP` keys that your JWT verifiers must support.
