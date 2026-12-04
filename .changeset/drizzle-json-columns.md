---
"@better-auth/drizzle-adapter": patch
---

On SQLite and MySQL, JSON and array fields are no longer stored twice encoded in `text({ mode: "json" })` and `json()` columns, so direct Drizzle queries read them as objects. Rows stored by earlier versions still read correctly, including after switching to the `relations-v2` adapter, and `relations-v2` now stringifies values for plain `text()` columns.
