---
"better-auth": patch
---

Organization permission checks now load all dynamic roles for an organization instead of stopping at the default query limit, so members assigned to dynamic roles beyond the first 100 are no longer denied access.
