---
"@better-auth/kysely-adapter": patch
"@better-auth/core": patch
"better-auth": patch
---

Support passing a `Bun.SQL` instance directly to `database` in the Kysely adapter for PostgreSQL and MySQL/MariaDB, using Bun's native connection pool for standalone queries and reserved connections for transactions.
