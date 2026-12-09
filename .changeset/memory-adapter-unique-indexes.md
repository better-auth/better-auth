---
"@better-auth/memory-adapter": minor
---

The memory adapter now rejects a `create` that would repeat a value in a unique table-level index, as SQL databases do. Tests that insert two records with the same unique value now fail with `Unique constraint failed`.
