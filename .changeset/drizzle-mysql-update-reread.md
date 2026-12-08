---
"@better-auth/drizzle-adapter": patch
---

On MySQL, `update` now returns the updated row when a range condition such as `expiresAt > now` checks a field the update changes. Previously it returned no row.
