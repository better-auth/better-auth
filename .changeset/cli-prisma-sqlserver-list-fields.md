---
"auth": patch
---

The Prisma schema generator now emits `String` columns for `string[]` and `number[]` fields on SQL Server, which rejects `String[]` and `Int[]` during `prisma validate`. Optional `number[]` fields on SQLite, MySQL, and SQL Server now generate `String?` instead of a required `String`.
