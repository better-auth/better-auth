---
"auth": patch
---

The Prisma schema generator now produces a schema that SQL Server accepts. List and JSON fields on SQL Server are emitted as `String` columns instead of `String[]`, `Int[]`, and `Json`, which the connector rejects. Running `generate` again also rewrites those fields in an existing schema.
