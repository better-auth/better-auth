---
"better-auth": patch
---

Migrations now create enum fields (`type: [...]`) with the same column type as string fields, so new MSSQL enum columns are `varchar` and can be filtered and indexed, and MySQL enum fields marked `unique` or `index` no longer fail to create. Existing MSSQL `text` enum columns are not altered and still show the type warning.
