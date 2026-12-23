---
"better-auth": patch
---

`auth migrate` can now add a required enum field with a default value to a table that already has rows on SQLite, PostgreSQL, and SQL Server. Previously, it stopped with an error saying the field had no default value. Existing rows now receive the default, including when the enum field is optional.
