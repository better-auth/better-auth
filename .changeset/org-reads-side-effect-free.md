---
"better-auth": patch
---

`getOrganization` and `getFullOrganization` no longer clear the caller's `activeOrganizationId` when returning `403` for a non-member.
