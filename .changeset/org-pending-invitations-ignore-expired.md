---
"better-auth": patch
---

Pending invitation lookups now exclude expired invitations in the database query and read all live pending invitations, so expired rows cannot hide an active pending invitation when re-inviting or resending.
