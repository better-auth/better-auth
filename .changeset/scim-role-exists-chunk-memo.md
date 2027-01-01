---
"@better-auth/scim": patch
---

SCIM Group membership batches now call `projection.roles.exists` once per distinct role in a work chunk instead of once per member.
