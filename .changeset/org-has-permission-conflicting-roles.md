---
"better-auth": patch
---

`hasPermission` now denies dynamic permissions for any organization role that has conflicting duplicate definitions in the database instead of merging them.
