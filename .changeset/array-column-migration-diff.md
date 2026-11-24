---
"better-auth": patch
---

Stop reporting `string[]` and `number[]` columns as a type mismatch in migration diffs on SQLite and MSSQL. Better Auth creates these columns as `text` and `varchar`, so every later `migrate` or `generate` run warned about columns it had created itself.
