---
"@better-auth/scim": patch
---

Added bounded optimistic conflict retry (up to three attempts) to `reconcileSCIMProjection` and `decommissionSCIMConnection` so transient concurrent SCIM mutations during domain replay succeed on retry instead of aborting with an internal error. Persistent contention still returns a `409 Conflict` error after three attempts.
