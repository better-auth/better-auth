---
"better-auth": patch
---

`getMigrations()` no longer warns that `string[]` and `number[]` fields have a different type in the database on SQLite and MSSQL, where Better Auth stores these arrays in text columns.
