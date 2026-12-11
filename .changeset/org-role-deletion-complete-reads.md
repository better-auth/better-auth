---
"better-auth": patch
---

Deleting an organization dynamic role that is still assigned to a member is now refused even when the organization has more members than `advanced.database.defaultFindManyLimit` (100 by default); previously the check could miss the member and delete the role.
