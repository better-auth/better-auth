---
"@better-auth/core": patch
"@better-auth/kysely-adapter": patch
"@better-auth/drizzle-adapter": patch
"@better-auth/prisma-adapter": patch
"@better-auth/mongo-adapter": patch
"@better-auth/memory-adapter": patch
---

Preserve `null` values for `json` fields on adapters without native JSON support instead of storing `"null"` text, while continuing to match existing legacy `"null"` rows in `eq null` and exclude them in `ne null` queries.
