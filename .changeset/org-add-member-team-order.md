---
"better-auth": patch
---

When you call `addMember` with a `teamId`, Better Auth now checks the team limit before creating the organization membership. If the team fills between that check and the final admission, Better Auth still rolls back the new membership.
