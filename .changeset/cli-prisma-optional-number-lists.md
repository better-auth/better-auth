---
"auth": patch
---

Optional `number[]` fields now generate a nullable `String?` column on SQLite, MySQL, and SQL Server. Before, they generated a required `String` column.
