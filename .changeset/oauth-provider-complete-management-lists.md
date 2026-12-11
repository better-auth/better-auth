---
"@better-auth/oauth-provider": patch
---

The OAuth client, consent, and resource list endpoints now return every matching record instead of stopping at `advanced.database.defaultFindManyLimit` (100 by default). These lists are now returned in `id` order.
