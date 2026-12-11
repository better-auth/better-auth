---
"@better-auth/memory-adapter": patch
---

Sort string fields with code-unit comparison instead of `localeCompare` so `sortBy` matches `gt`, `gte`, `lt`, and `lte` filters during cursor pagination.
