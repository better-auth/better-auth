---
"@better-auth/mongo-adapter": patch
---

Encode MongoDB equality filters with explicit `$eq` and reject unsupported `where` values (such as objects, `undefined`, non-strings on pattern operators, or arrays on scalar fields) with `INVALID_WHERE_VALUE`.
