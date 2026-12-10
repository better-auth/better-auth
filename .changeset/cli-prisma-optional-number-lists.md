---
"auth": patch
---

Optional `number[]` fields now generate a nullable `String?` column on SQLite and MySQL. Before, they generated a required `String` column.
