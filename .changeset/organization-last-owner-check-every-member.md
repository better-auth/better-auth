---
"better-auth": patch
---

Removing, leaving, or demoting an owner no longer fails as the last owner when another owner is listed past `advanced.database.defaultFindManyLimit` (100 by default) or `membershipLimit` members.
