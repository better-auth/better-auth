---
"better-auth": patch
---

Organization list endpoints (`listOrganizations`, `listOrganizationTeams`, `listTeamMembers`, `listUserTeams`, `listInvitations`, `listUserInvitations`, and `listOrgRoles`) now return every matching record instead of truncating at `advanced.database.defaultFindManyLimit` (100 by default). These lists are now returned in `id` order.
