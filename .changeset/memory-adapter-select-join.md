---
"@better-auth/memory-adapter": patch
---

Memory adapter `findMany` with a join no longer merges rows into one when `id` is not in `select`.
