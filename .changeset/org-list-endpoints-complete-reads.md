---
"better-auth": patch
---

Organization list endpoints (`listOrganizations`, `listOrganizationTeams`, `listTeamMembers`, `listUserTeams`, `listInvitations`, `listUserInvitations`, and `listOrgRoles`) now return every matching record instead of truncating at the default query limit. `listUserInvitations` also filters to pending invitations in the database query so canceled or accepted invitations cannot hide pending ones.
