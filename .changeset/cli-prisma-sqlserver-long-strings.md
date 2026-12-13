---
"auth": patch
---

On SQL Server, the Prisma schema generator now types new text, list, and JSON fields as `@db.NVarChar(Max)`, so long or encrypted OAuth tokens no longer fail with a string truncation error. IDs, references, and unique, indexed, or sortable fields keep the default `NVARCHAR(1000)`, because SQL Server cannot index `NVARCHAR(MAX)`.

`generate` does not widen existing `String` fields. In an existing schema, add `@db.NVarChar(Max)` to `Account.accessToken`, `Account.refreshToken`, and `Account.idToken`, then create and apply a migration.
