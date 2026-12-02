---
"@better-auth/core": minor
"@better-auth/drizzle-adapter": minor
"@better-auth/kysely-adapter": minor
"@better-auth/memory-adapter": minor
"@better-auth/mongo-adapter": minor
"@better-auth/prisma-adapter": minor
---

`findAll` returns every matching row, including joined one-to-many relations unless the join sets `limit`. Factory-wrapped adapters get the root query without custom-adapter changes. Custom adapters that implement native joins must treat an omitted `join.limit` as unbounded. First-party adapters omit the query cap (`supportsUnboundedFindMany`). Custom adapters without that flag still receive a numeric `limit` on the root query (`count` then `findMany({ limit: total })`). Omitting `limit` on `findMany` still defaults to 100 (`advanced.database.defaultFindManyLimit`).
