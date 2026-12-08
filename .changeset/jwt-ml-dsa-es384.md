---
"better-auth": patch
"@better-auth/oauth-provider": patch
---

The JWT plugin can now sign with ML-DSA-44, ML-DSA-65, ML-DSA-87, and ES384, and OAuth provider resources accept them as `signingAlgorithm`. The JWKS publishes ML-DSA keys as `AKP` keys (RFC 9964), which some JWKS libraries reject along with the rest of the key set.

ID tokens signed with an ML-DSA key carry an `at_hash` computed with SHAKE256, as the OpenID Connect Token Hash Algorithms draft specifies. The `at_hash` for every other algorithm is unchanged.

Custom key stores can omit the stored algorithm for P-384 and ML-DSA keys. The plugin reads it from the public key.
