---
"better-auth": minor
"@better-auth/oauth-provider": minor
---

The JWT plugin can now sign tokens with the fully-specified `Ed25519` algorithm from RFC 9864 by setting `jwks.keyPairConfig.alg` to `"Ed25519"`, for verifiers that reject the deprecated `EdDSA` identifier. The OAuth provider accepts `Ed25519` keys and computes the ID token `at_hash` for them with SHA-512.
