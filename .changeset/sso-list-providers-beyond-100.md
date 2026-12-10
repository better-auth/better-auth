---
"@better-auth/sso": patch
---

`GET /sso/providers` now lists every provider the signed-in user can access, including providers of organizations they administer, instead of stopping at `advanced.database.defaultFindManyLimit` (100 by default) rows per lookup.
