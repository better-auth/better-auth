---
"@better-auth/prisma-adapter": patch
---

The Prisma adapter's `update` and `incrementOne` now keep every condition when a predicate compares the same field twice. Only the last condition used to apply, so the call could change a record that an earlier condition excluded.
