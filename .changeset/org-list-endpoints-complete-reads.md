---
"better-auth": patch
---

Organization list endpoints (`listOrganizations`, `listOrganizationTeams`, `listTeamMembers`, `listUserTeams`, `listInvitations`, `listUserInvitations`, and `listOrgRoles`) now return every matching record instead of truncating at the default query limit. These lists now come back in ID order every time, not only past the limit.
