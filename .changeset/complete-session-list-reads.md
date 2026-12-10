---
"better-auth": patch
---

Listing sessions, listing a user's sessions as an admin, and revoking other sessions now return and revoke all matching sessions even when the count exceeds `defaultFindManyLimit` (or the default 100-row limit).
