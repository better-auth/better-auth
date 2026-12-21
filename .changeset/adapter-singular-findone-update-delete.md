---
"@better-auth/kysely-adapter": patch
"@better-auth/drizzle-adapter": patch
"@better-auth/memory-adapter": patch
"@better-auth/prisma-adapter": patch
"@better-auth/core": patch
"better-auth": patch
---

`findOne`, `update`, and `delete` now affect at most one matching row, even when the `where` clause is not unique.
