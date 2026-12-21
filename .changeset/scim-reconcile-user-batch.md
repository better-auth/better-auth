---
"@better-auth/scim": minor
---

SCIM projection and identity can now reconcile many users in one application callback. Configure `projection.reconcileUserBatch` or `identity.reconcileUserBatch` to bulk-write complete desired state for a work chunk. When both a per-user and a batch hook are set, only the batch hook runs.
