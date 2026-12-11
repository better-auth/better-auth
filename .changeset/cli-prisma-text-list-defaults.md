---
"auth": patch
---

The Prisma schema generator now writes list defaults as JSON strings, such as `@default("[]")`, on SQLite and SQL Server, and leaves them out on MySQL. Before, it wrote list literals that Prisma rejects on the `String` columns these providers use for lists. Running `generate` again also fixes those defaults in an existing schema. Better Auth still applies the default when it creates a row.
