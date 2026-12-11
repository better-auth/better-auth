---
"@better-auth/kysely-adapter": patch
---

`contains`, `starts_with`, and `ends_with` treat `%` and `_` as literals in LIKE patterns. On MSSQL, `[` is also treated as a literal.
