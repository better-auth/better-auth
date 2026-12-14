---
"@better-auth/mongo-adapter": patch
---

Queries on MongoDB reference fields renamed with `fieldName` now serialize string IDs to `ObjectId` or `UUID` values so lookups match stored documents.
