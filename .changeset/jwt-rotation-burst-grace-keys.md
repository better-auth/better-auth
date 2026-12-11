---
"@better-auth/core": patch
"better-auth": patch
---

The JWT plugin keeps recently retired verification keys in `/jwks` when concurrent rotations fill its newest-key page.
