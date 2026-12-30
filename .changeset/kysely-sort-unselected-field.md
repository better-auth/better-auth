---
"@better-auth/kysely-adapter": patch
---

`findMany` no longer fails or returns rows in the wrong order when `sortBy` uses a field that is not in `select`.
