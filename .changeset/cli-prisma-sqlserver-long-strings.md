---
"auth": patch
---

On SQL Server, the Prisma schema generator now types text, list, and JSON columns that have no index as `@db.NVarChar(Max)`, so long or encrypted OAuth tokens no longer fail with error 2628; in an existing schema, add `@db.NVarChar(Max)` by hand to `Account.accessToken`, `Account.refreshToken`, and `Account.idToken`, then create and apply a migration. Running `generate` again does not change existing fields. Indexed, unique, and sortable columns keep the default `NVARCHAR(1000)`, because SQL Server cannot index `NVARCHAR(MAX)`.
