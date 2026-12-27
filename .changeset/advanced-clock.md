---
"@better-auth/core": patch
"better-auth": patch
---

Add an `advanced.clock` option (`{ now: () => Date }`) to supply a custom clock for session timestamps, expiry checks, renewal, freshness checks, and compact cookie cache timing.
