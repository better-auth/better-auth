---
"@better-auth/prisma-adapter": patch
---

The Prisma adapter's `delete` and `consumeOne` now use an `id` condition as the record key only when it is a case-sensitive equality. A condition such as `id` not equal to a value used to be read as the key, so the call could delete the record the condition excluded. `delete` with such a condition now removes one record that matches the whole predicate.
