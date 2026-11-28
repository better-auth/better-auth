---
"better-auth": patch
---

Stop allowed requests from extending the rate-limit window on memory and database storage, so steady traffic below `max` per `window` no longer gets a 429. Database rate-limit counters reset once after upgrading.
