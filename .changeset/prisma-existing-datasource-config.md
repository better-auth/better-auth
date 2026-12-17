---
"auth": patch
---

Fix schema generation for existing Prisma 7 projects by dropping legacy datasource connection settings from the generated schema and preserving the configured Prisma Client generator and output.
