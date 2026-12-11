---
"@better-auth/memory-adapter": patch
---

Preserve explicit numeric `id` values passed with `forceAllowId: true` under `advanced.database.generateId: "serial"` instead of overwriting them with the next sequential ID.
