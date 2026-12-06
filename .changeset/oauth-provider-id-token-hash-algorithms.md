---
"@better-auth/oauth-provider": minor
"better-auth": minor
---

OAuth Provider calculates ID token `at_hash` using the signing key and the OpenID Connect Token Hash Algorithm draft. If you already use custom signing keys with ML-DSA, Ed448, explicitly named `Ed25519`, or `SLH-DSA-SHAKE-128s`, update relying parties that verify the previous hash to use the draft's digest for that algorithm.

The JWT plugin now requires `jwks.keyPairConfig.crv` when `jwt.sign` uses `alg: "EdDSA"`. If your custom signer omitted the curve, set it to `"Ed25519"` or `"Ed448"` to match your signing key. TypeScript and plugin initialization both enforce this requirement. Locally managed EdDSA keys still default to Ed25519. If an interface extends `JwtOptions`, use an intersection type to compose your options with `JwtOptions`. An unknown EdDSA curve or `alg: "none"` returns `server_error` when the ID token needs an `at_hash` claim. Unlisted algorithms keep their previous digest and log a warning once per algorithm.
