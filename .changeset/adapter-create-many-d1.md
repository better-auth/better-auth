---
"better-auth": patch
"@better-auth/kysely-adapter": patch
"@better-auth/drizzle-adapter": patch
---

Cloudflare D1 `createMany` uses a 100-parameter limit. Passing `database: env.DB` or a Drizzle SQLite client that looks like D1 selects 100 automatically. Wrapped Kysely D1 configs should set `createManyMaxParameters: 100`.
