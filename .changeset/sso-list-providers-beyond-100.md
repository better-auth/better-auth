---
"@better-auth/sso": patch
---

`GET /sso/providers` now lists every provider the signed-in user can access, including providers of organizations they administer, even when there are more providers or organization memberships than `advanced.database.defaultFindManyLimit` (100 by default).
