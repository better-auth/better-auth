---
"better-auth": patch
---

Re-inviting a user or resending their invitation now finds the live pending invitation even when that email has more expired invitations than `advanced.database.defaultFindManyLimit` (100 by default).
