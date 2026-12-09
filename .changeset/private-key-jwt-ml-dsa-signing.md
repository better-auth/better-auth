---
"@better-auth/core": patch
"@better-auth/sso": patch
---

`private_key_jwt` client assertions can now be signed with ML-DSA-44, ML-DSA-65, and ML-DSA-87, from a JWK or a PKCS#8 key, including through an SSO provider's `privateKeyAlgorithm`.
