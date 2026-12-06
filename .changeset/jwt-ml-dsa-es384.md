---
"better-auth": patch
"@better-auth/oauth-provider": patch
---

The JWT plugin can now sign with ML-DSA-44, ML-DSA-65, ML-DSA-87, and ES384, and OAuth provider resources accept them as `signingAlgorithm`.

OAuth Provider computes `at_hash` using the signing key and the digest table in the OpenID Connect Token Hash Algorithm draft, including its provisional SLH-DSA recommendations. Relying parties that matched the former hashes for ML-DSA, Ed448, explicitly named `Ed25519`, or `SLH-DSA-SHAKE-128s` must use the draft's digest for those algorithms.

Unlisted algorithms keep the previous suffix-based digest. The provider logs a warning once per unlisted algorithm. For a custom `EdDSA` signer, the provider uses `jwks.keyPairConfig.crv` and defaults to Ed25519 when it is omitted. An unknown EdDSA curve or `alg: "none"` returns `server_error` when issuing an ID token with `at_hash`.
