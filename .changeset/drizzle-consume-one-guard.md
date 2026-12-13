---
"@better-auth/drizzle-adapter": patch
---

The Drizzle adapter's `consumeOne` now checks its predicate again when it deletes the row, as the Kysely adapter does. On PostgreSQL, a row that a concurrent update had just moved out of the predicate could still be consumed.
