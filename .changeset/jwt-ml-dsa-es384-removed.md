---
"better-auth": patch
"@better-auth/oauth-provider": patch
---

The ML-DSA and ES384 JWT signing keys added in 1.8.0-beta.13 are removed for now and will be reworked. If you use one, switch `keyPairConfig.alg` or the resource `signingAlgorithm` to a supported algorithm such as EdDSA, ES256, or RS256, and rotate any stored ML-DSA or ES384 key, because tokens keep being signed with it until it is replaced.
