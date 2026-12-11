---
"@better-auth/scim": patch
---

Added optimistic subject-conflict retry to `reconcileSCIMProjection` and `decommissionSCIMConnection` so concurrent SCIM mutations during domain replay retry cleanly instead of failing with a conflict error.
