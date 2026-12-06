---
"@better-auth/oauth-provider": minor
---

OAuth Provider calculates ID token `at_hash` using the signing key and the OpenID Connect Token Hash Algorithm draft. If you already use custom signing keys with ML-DSA, Ed448, explicitly named `Ed25519`, or `SLH-DSA-SHAKE-128s`, update relying parties that verify the previous hash to use the draft's digest for that algorithm.

For custom `EdDSA` signers, set `jwks.keyPairConfig.crv` to match the signing key. The default is Ed25519. To use an Ed448 key, set `jwks.keyPairConfig` to `{ alg: "EdDSA", crv: "Ed448" }` with `jwks.remoteUrl` and a custom `jwt.sign` callback that signs with the key. An unknown EdDSA curve or `alg: "none"` returns `server_error` when the ID token needs an `at_hash` claim. Unlisted algorithms keep their previous digest and log a warning once per algorithm.
