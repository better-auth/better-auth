---
"@better-auth/passkey": patch
---

Set `registration.supportedAlgorithmIDs` to choose which algorithms to offer for new passkeys, in preference order. Registration rejects credentials that use an algorithm outside your list.
