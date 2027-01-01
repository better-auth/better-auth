---
"@better-auth/prisma-adapter": patch
---

Fixed `in` and `not_in` filters on Prisma JSON fields. The adapter now compares each candidate with `equals` so Prisma Client accepts the query.
