---
"better-auth": patch
---

Deleting an organization dynamic role that is still assigned to a member is now refused in large organizations too; previously the check could miss the member and delete the role.
