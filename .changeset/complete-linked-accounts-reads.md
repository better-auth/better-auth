---
"better-auth": patch
---

Listing a user's linked accounts now returns all linked accounts even when a user has more accounts than `defaultFindManyLimit` (or the default 100-row limit). The list is now returned in account ID order for every user.
