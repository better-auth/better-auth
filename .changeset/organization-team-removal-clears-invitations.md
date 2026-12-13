---
"better-auth": patch
---

Removing a team now clears it from every pending invitation that names it, including invitations past `advanced.database.defaultFindManyLimit` (100 by default).
