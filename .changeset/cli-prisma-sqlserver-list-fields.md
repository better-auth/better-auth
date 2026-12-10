---
"auth": patch
---

The Prisma schema generator now produces a schema that SQL Server accepts. List and JSON fields on SQL Server are emitted as `String` columns instead of `String[]`, `Int[]`, and `Json`, which the connector rejects. `generate` does not change fields that already exist in your schema, so change any such field to `String` by hand.
