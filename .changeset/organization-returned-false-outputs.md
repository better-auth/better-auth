---
"better-auth": patch
---

Omit `returned: false` fields consistently from organization member, invitation, team, and role responses, and reject filtering or sorting organization members by `returned: false` fields.

Because filtering is applied in `getOrgAdapter` (matching existing organization and team filtering), organization hooks (such as `afterAddMember` and `afterCreateInvitation`), `sendInvitationEmail`, and direct callers of `getOrgAdapter` also receive member and invitation objects without `returned: false` fields; read those fields from the database when needed on the server.
