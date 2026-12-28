---
"better-auth": patch
---

`verification.storeIdentifier.overrides` now applies the longest prefix that matches an identifier, instead of the first one declared. If your overrides overlap, such as `email` and `email-verification`, codes and links issued before upgrading may need to be requested again.
