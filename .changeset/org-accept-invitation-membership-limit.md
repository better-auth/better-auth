---
"better-auth": patch
---

Accepting an organization invitation now honors a `membershipLimit` of `0` and reconciles the resolved limit after member creation, releasing any team seats acquired by a rejected acceptance.
