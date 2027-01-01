---
"@better-auth/core": patch
"@better-auth/drizzle-adapter": patch
"@better-auth/kysely-adapter": patch
---

Fixed case-insensitive `eq`, `ne`, `in` and `not_in` comparisons of JSON strings on PostgreSQL and MySQL, and on SQLite with Drizzle's JSON mode. A filter for `"ADA"` matches `"Ada"`, and a filter for `"1"` leaves out the number `1`.
