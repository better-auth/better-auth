---
"better-auth": patch
---

Omit `returned: false` fields consistently from organization member, invitation, team, and role responses, and reject filtering or sorting organization members by `returned: false` fields. Server code that calls `getOrgAdapter().findFullOrganization` directly now receives stored member and invitation fields and should omit `returned: false` fields before sending them to clients.
