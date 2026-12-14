---
"better-auth": patch
---

When you pass a `teamId` to `addMember`, Better Auth checks the team limit before creating the organization membership. If you use a `maximumMembersPerTeam` callback, Better Auth rechecks membership and organization capacity after it returns.

If the team fills between the initial check and final admission, Better Auth still rolls back the new membership.
