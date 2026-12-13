---
"better-auth": patch
"@better-auth/core": patch
---

Session listing, `revokeOtherSessions`, and bulk `delete` database hooks now cover every matching row instead of stopping at the default 100-row `findMany` limit. Bulk deletes also skip the pre-delete snapshot query when no `delete` hooks are registered for the model.
