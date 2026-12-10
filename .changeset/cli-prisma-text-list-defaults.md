---
"auth": patch
---

The Prisma schema generator now writes list defaults as JSON strings, such as `@default("[]")`, on SQLite, MySQL, and SQL Server, where lists are stored in `String` columns. Before, it wrote list literals that Prisma rejects on those columns. Running `generate` again also replaces those defaults in an existing schema.
