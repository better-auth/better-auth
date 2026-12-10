---
"auth": patch
---

On SQL Server, the Prisma schema generator now types text, list, and JSON columns that have no index as `@db.NVarChar(Max)`, so long or encrypted OAuth tokens no longer fail with error 2628; in an existing schema, add `@db.NVarChar(Max)` by hand to `Account.accessToken`, `Account.refreshToken`, and `Account.idToken`, then create and apply a migration. Running `generate` again does not widen existing `String` fields, but list and JSON fields that it rewrites from earlier output get the new type. IDs, references, and indexed, unique, or sortable columns keep the default `NVARCHAR(1000)`, because SQL Server cannot index `NVARCHAR(MAX)`; when a new index covers an existing field, `generate` removes its `@db.NVarChar(Max)`.
