---
"better-auth": patch
---

Removing an organization member now clears their team memberships and releases their team seats across all teams in the organization, including teams past `advanced.database.defaultFindManyLimit` (100 by default).
