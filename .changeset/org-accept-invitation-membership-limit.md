---
"better-auth": patch
---

Accepting an organization invitation now honors a `membershipLimit` of `0` and enforces the limit when invitations are accepted concurrently, releasing any team seats acquired by a rejected acceptance.
