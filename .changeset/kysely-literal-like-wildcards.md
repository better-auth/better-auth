---
"@better-auth/kysely-adapter": patch
---

Treat `contains`, `starts_with`, and `ends_with` values as literal text by escaping SQL `LIKE` wildcards (`%`, `_`, `!`, and `[` on SQL Server) with an explicit `ESCAPE '!'` clause, and reject `null`, `undefined`, objects, and arrays as pattern operands.
