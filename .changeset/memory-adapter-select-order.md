---
"@better-auth/memory-adapter": patch
---

Memory adapter `findMany` now sorts by `sortBy` even when the sorted field is not in `select`.
