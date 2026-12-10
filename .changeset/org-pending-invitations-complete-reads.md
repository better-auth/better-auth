---
"better-auth": patch
---

Pending invitation lookups now read every pending invitation, so expired rows past `advanced.database.defaultFindManyLimit` (100 by default) cannot hide an active pending invitation when re-inviting or resending.
