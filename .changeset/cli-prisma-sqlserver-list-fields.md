---
"auth": patch
---

The Prisma schema generator now emits `String` columns for `string[]` and `number[]` fields on SQL Server, which rejects `String[]` and `Int[]` during `prisma validate`. On SQLite, MySQL, and SQL Server, list defaults are now written as JSON strings, such as `@default("[]")`, instead of list literals that Prisma rejects, and optional `number[]` fields generate `String?` instead of a required `String`.
