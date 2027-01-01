---
"@better-auth/kysely-adapter": patch
---

Fixed `in` and `not_in` filters on PostgreSQL `json` and `jsonb` fields so node-postgres matches JSON strings without confusing them with numbers. For example, `["1"]` now matches the string `"1"` and leaves the number `1` out.
