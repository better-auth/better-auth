---
"auth": patch
---

The Prisma schema generator now gives optional `number[]` fields a nullable `String?` column on SQLite and MySQL. Before, it generated a required `String` column.
