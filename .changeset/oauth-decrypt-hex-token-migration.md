---
"better-auth": patch
---

Prevent `decryptOAuthToken` from misclassifying legacy plain-text hexadecimal tokens shorter than 82 lowercase hex characters as encrypted ciphertexts when `account.encryptOAuthTokens` is enabled. Tokens starting with `$ba$` now require a valid versioned envelope and ciphertext to be decrypted, and uppercase hexadecimal tokens are treated as plain text instead of ciphertext.
