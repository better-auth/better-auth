---
"@better-auth/sso": patch
---

SAML pre-decryption encryption algorithm policy (`saml.algorithms`) now enforces configured deprecation and allowlist rules even when `EncryptedAssertion`, `EncryptedData`, `EncryptedKey`, or `EncryptionMethod` elements omit or use non-standard XML namespaces. Valid supported encrypted assertions continue to be accepted and decrypted as configured.
