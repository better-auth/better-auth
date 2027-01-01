---
"@better-auth/core": patch
---

Adapter queries now return selected fields under their schema keys when `select` uses a custom column name. For example, if `user.fields.name` is `"full_name"`, selecting `"full_name"` returns `name` in `findMany`, `findOne`, and `create` results.
