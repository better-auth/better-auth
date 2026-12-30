---
"better-auth": patch
---

A numeric `membershipLimit` of `0` now blocks adding members and accepting invitations. Previously `0` was treated as unset, so organizations could grow up to the default limit of 100.
