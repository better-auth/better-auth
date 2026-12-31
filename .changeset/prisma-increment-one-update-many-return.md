---
"@better-auth/prisma-adapter": patch
---

`prismaAdapter` now uses `updateManyAndReturn` in `incrementOne` on PostgreSQL, CockroachDB, and SQLite when supported by the Prisma client, avoiding spurious `P2025` error logs during concurrent guarded counter updates such as API-key rate-limit window resets.
