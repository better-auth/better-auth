---
"@better-auth/scim": patch
---

SCIM now rejects live User and Group writes when `projection` is set without `reconcileUser` or `reconcileUserBatch`, instead of persisting the directory change and skipping application reconcile.
