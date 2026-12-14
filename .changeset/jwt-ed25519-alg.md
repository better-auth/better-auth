---
"better-auth": patch
"@better-auth/oauth-provider": patch
---

The JWT plugin can now sign with the fully specified `Ed25519` algorithm from RFC 9864 when `jwks.keyPairConfig.alg` is `"Ed25519"`, and OAuth provider resources accept it as `signingAlgorithm`. Tokens and the JWKS carry `alg: "Ed25519"`, and ID tokens signed with it carry an `at_hash` computed with SHA-512. `EdDSA` stays the default.

Custom key stores can omit the stored algorithm for a key whose public JWK has `alg: "Ed25519"`. The plugin reads it from the public key. Ed25519 keys without a stored algorithm or a public JWK `alg` still sign as `EdDSA`.
