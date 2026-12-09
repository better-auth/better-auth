---
"better-auth": patch
---

`organizationLimit`, `maximumTeams` and `invitationLimit` now count every row instead of the first 100, and the last owner check, member removal and team removal no longer miss owners, teams or invitations past the first 100 rows of an organization. Removing an owner on Cloudflare D1 no longer fails with too many SQL variables once the organization has 100 members.
