---
"auth": patch
---

On MySQL, the Prisma schema generator now types new list and JSON fields as `@db.Text` instead of `VARCHAR(191)`, so an OAuth client with a few redirect URIs no longer fails to save with error 1406. IDs, references, and unique or indexed fields keep their bounded type. JSON fields typed as `@db.Text` no longer get a database default, because MySQL rejects defaults on `TEXT` columns. Better Auth still applies the default when it creates a row.

`generate` does not widen existing fields. In an existing schema, add `@db.Text` to list and JSON fields that are not IDs, references, unique, or indexed, remove any `@default(...)` on them, then create and apply a migration.
