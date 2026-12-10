---
"better-auth": patch
---

Organization permission checks now load all dynamic roles for an organization instead of stopping at `advanced.database.defaultFindManyLimit` (100 by default), so members assigned to dynamic roles past that limit are no longer denied access.
