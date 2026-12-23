---
"better-auth": patch
---

`POST /organization/leave` now runs the `beforeRemoveMember` and `afterRemoveMember` hooks.

Leaving an organization deletes the membership, but it skipped the removal hooks, so a rule in `beforeRemoveMember` that refuses a removal could be bypassed by the member leaving instead. A hook that throws now refuses the leave and keeps the membership, and `afterRemoveMember` runs once the member has left.
