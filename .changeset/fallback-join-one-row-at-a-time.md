---
"@better-auth/core": patch
---

`findMany` resolves fallback joins one row at a time. Their lookups no longer run concurrently on one database connection, which happened inside `runWithTransaction` or with a driver built on a single client, and which `pg` warns about and will refuse in pg@9.
