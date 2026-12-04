---
"@better-auth/drizzle-adapter": patch
---

On PostgreSQL, `consumeOne` no longer deletes and returns a row whose `where` stopped matching while it waited on a concurrent write. It now consumes the next matching row instead, or returns `null`.
