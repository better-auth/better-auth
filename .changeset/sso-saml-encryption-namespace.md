---
"@better-auth/sso": patch
---

SAML encryption-algorithm validation now rejects encrypted assertions with missing or non-standard XML namespaces on `EncryptedAssertion`, `EncryptedData`, `EncryptedKey`, or `EncryptionMethod`, a missing `EncryptedData` element, missing, duplicate, or misplaced `EncryptionMethod` elements, or a missing, empty, or whitespace-padded `Algorithm` attribute before decryption with `SAML_INVALID_ENCRYPTED_ASSERTION`.
