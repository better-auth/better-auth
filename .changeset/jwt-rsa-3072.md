---
"better-auth": patch
---

The JWT plugin now generates new `RS256` and `PS256` keys with a 3072-bit modulus instead of 2048-bit. Existing keys are unchanged, and `keyPairConfig.modulusLength` still sets the size.
