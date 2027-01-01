---
"@better-auth/memory-adapter": patch
---

Range queries (`lt`, `lte`, `gt`, `gte`) on the memory adapter no longer match rows whose field is null or missing, matching the SQL and MongoDB adapters.
