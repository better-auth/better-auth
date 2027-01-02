---
"@better-auth/kysely-adapter": patch
---

Auth requests no longer fail with `searchPath.find is not a function` on Postgres drivers that return arrays as text, such as postgres.js 3 with `fetch_types: false`.
