---
"@better-auth/core": patch
---

Calling `adapter.delete` with an empty `where` now leaves every row unchanged. Use `deleteMany` when you intend to delete all matching rows.
