---
"@better-auth/prisma-adapter": patch
---

Case-insensitive string filters in the Prisma adapter now forward `mode: "insensitive"` on CockroachDB. Previously, case-insensitive lookups dropped the mode option and ran case-sensitively on CockroachDB.
