---
"@better-auth/drizzle-adapter": patch
---

On MySQL, the Drizzle adapter's `update` returns `null` when its predicate matched no row. It used to read the row back by the updated values and could return a row that the update never wrote.
