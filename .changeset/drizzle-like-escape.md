---
"@better-auth/drizzle-adapter": patch
---

`contains`, `starts_with`, and `ends_with` treat `%` and `_` as literals in LIKE patterns.
