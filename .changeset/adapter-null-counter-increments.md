---
"@better-auth/kysely-adapter": patch
"@better-auth/drizzle-adapter": patch
"@better-auth/prisma-adapter": patch
"@better-auth/mongo-adapter": patch
---

`incrementOne` now starts a NULL counter from 0 in the Kysely, Drizzle, Prisma, and MongoDB adapters. Before, a nullable counter that held NULL stayed NULL on SQL databases and made the update fail on MongoDB. A guard such as `count > 0` still does not match a NULL counter.

On MongoDB, increments now run as an update pipeline, which needs MongoDB 4.2 or later. Calls that only set fields still use a plain `$set`.
