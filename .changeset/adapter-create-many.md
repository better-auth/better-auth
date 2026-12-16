---
"@better-auth/core": minor
"better-auth": minor
"@better-auth/kysely-adapter": minor
"@better-auth/drizzle-adapter": minor
"@better-auth/prisma-adapter": minor
"@better-auth/mongo-adapter": minor
"@better-auth/memory-adapter": minor
"@better-auth/test-utils": minor
---

Adapters now expose `createMany` for inserting many rows of one model in one call. The factory always provides it, chunks around adapter-specific insert constraints, inserts mixed-key rows one at a time, and falls back to sequential `create` when an adapter has no native implementation or cannot return generated ids in bulk. Results are returned in input order.
