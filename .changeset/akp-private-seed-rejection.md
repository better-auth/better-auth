---
"@better-auth/core": patch
"@better-auth/oauth-provider": patch
---

Client registration and key rotation now reject ML-DSA (`AKP`) JWKs that contain a private seed (`priv`). When the verifier allows the DPoP proof's algorithm, a proof JWK containing `priv` returns `invalid_dpop_proof` with "DPoP proof jwk must not contain private key material".
