---
"better-auth": patch
---

Listing organization members and loading a full organization now chunk user lookups so pages of 100 or more members stay within database bound-parameter limits and return every member's user regardless of `membershipLimit` or `advanced.database.defaultFindManyLimit` (100 by default).
