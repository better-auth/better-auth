---
"better-auth": patch
---

JWT plugin EdDSA and ECDSA keys created before v1.7.0 now keep their algorithm when `jwks.keyPairConfig.alg` changes, so signing no longer fails, tokens they signed keep verifying, and the JWKS endpoint labels them correctly.
