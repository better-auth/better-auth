---
"better-auth": patch
---

Accepting an organization invitation now honors a `membershipLimit` of `0` and checks the limit again after creating the member.

If another request fills the last place, the invitation returns to pending and the attempt releases any team seats it acquired. When the check fails after a caller's transaction commits, Better Auth also restores the previous active organization and team if the rejected selection is still active.
