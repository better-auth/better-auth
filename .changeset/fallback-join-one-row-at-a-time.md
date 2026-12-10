---
"@better-auth/core": patch
---

`findMany` with a `join` now resolves rows one at a time, so fallback-join lookups no longer run concurrently. This avoids overlapping queries on one connection (inside `runWithTransaction`, or with a driver built on a single client), which `pg` warns about and `pg@9` will refuse. On pooled adapters, `findMany` calls with a fallback join can be slower, since their lookups no longer run in parallel. `findMany` without a `join` is unchanged.
