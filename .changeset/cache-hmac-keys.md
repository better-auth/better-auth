---
"better-auth": patch
---

Better Auth now reuses the key it imports from a string secret, instead of importing it again each time it signs or verifies a cookie, token, or link.
