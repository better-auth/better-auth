---
"@better-auth/core": patch
---

Adapter queries now return selected fields under their schema keys when `select` uses a custom column name. For example, if `user.fields.name` is `"full_name"`, selecting `"full_name"` returns `name` in `findMany`, `findOne`, and `create` results.

The factory now forwards nonempty `select` lists to custom adapters on `create` as well as `findOne` and `findMany`. With the default output transform enabled, these lists contain schema keys. If your adapter passes `select` directly to the database, use `getFieldName` to resolve each key to its column first. Setting `disableTransformOutput: true` skips name conversion and result filtering.
