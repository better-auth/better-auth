---
"@better-auth/kysely-adapter": patch
---

JSON arrays stored in `json` fields through the Kysely adapter with Postgres.js now read back as arrays instead of strings. Previously affected rows are not repaired automatically and may require manual correction.
