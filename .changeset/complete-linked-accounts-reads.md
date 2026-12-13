---
"better-auth": patch
---

Listing a user's linked accounts now returns all linked accounts even when a user has more accounts than `advanced.database.defaultFindManyLimit` (100 by default). The list is now returned in `id` order.
