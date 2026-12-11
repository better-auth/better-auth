---
"@better-auth/core": patch
"@better-auth/oauth-provider": patch
---

Enforce single-use `private_key_jwt` assertion `jti` checks under `advanced.database.generateId: "serial"` on databases whose integer ID column accepts explicit values (such as PostgreSQL, MySQL, and SQLite), allow `allowClientKeyRotation` with serial IDs on those databases, and allow a `jti` to be reused once its previous record has expired. SQL Server `IDENTITY` columns keep the previous fallback and warning.
