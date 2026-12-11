---
"better-auth": patch
---

Removing an organization member now revokes their team memberships and releases team seats before deleting the organization membership, so a concurrent organization-only re-admission does not inherit old teams while concurrent team-scoped re-admissions keep their newly granted teams. `addTeamMember` now rolls back a team membership it created if the organization member was removed or replaced before admission finished.
