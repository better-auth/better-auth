---
"@better-auth/prisma-adapter": patch
---

The Prisma adapter now passes native arrays for `string[]` and `number[]` fields on CockroachDB. Previously, it JSON-serialized list values into strings, which Prisma rejected against the generated `String[]` and `Int[]` columns.
