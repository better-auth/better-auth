---
"better-auth": patch
---

Plugins can now derive a separate encryption key for each value they encrypt with `deriveEncryptionKey(secret, purpose)` from `better-auth/crypto`, so a ciphertext made for one purpose cannot be decrypted as another. Pass the result as `key` to `symmetricEncrypt` and `symmetricDecrypt`. Rotated secret versions are kept, and keys match the ones 1.8 derives, so values encrypted on 1.7 still decrypt after upgrading.
