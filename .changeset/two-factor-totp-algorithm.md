---
"better-auth": patch
---

Added `totpOptions.algorithm` to the two-factor plugin, so TOTP codes can use SHA-256 or SHA-512 instead of the default SHA-1. The TOTP URI includes the algorithm when it is not SHA-1.
