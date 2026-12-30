---
"@better-auth/mongo-adapter": patch
---

Sort MongoDB query results before applying the `select` projection so `sortBy` still orders rows when the sort field is not selected.
