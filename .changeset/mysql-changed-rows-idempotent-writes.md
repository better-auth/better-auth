---
"@better-auth/kysely-adapter": patch
---

On MySQL drivers that report changed rows instead of matched rows, such as a `mysql2` pool with `flags: '-FOUND_ROWS'` or PlanetScale, the Kysely adapter's `update` and `incrementOne` now return the row when the write left every value unchanged. They used to return `null`, as if no row had matched.
