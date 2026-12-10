---
"auth": patch
---

The Prisma schema generator now produces a schema that SQL Server accepts. List and JSON fields on SQL Server are emitted as `String` columns instead of `String[]`, `Int[]`, and `Json`, which the connector rejects. On SQLite, MySQL, and SQL Server, list defaults are now written as JSON strings, such as `@default("[]")`, and optional `number[]` fields generate `String?` instead of a required `String`.
