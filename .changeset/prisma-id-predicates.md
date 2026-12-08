---
"@better-auth/prisma-adapter": patch
---

The Prisma adapter now keeps every condition when a predicate compares the same field twice, and uses an `id` condition as the row key in `delete` and `consumeOne` only when it is a case-sensitive equality. A condition such as `id` not equal to a value was read as the key and could target the row it excluded.
