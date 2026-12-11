---
"better-auth": patch
---

Prevent `decryptOAuthToken` from misclassifying legacy plain-text hexadecimal tokens shorter than 82 lowercase hex characters as encrypted ciphertexts when `account.encryptOAuthTokens` is enabled.
