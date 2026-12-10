---
"@better-auth/sso": patch
---

`GET /sso/providers` now lists every provider the signed-in user can access, including providers of organizations they administer, instead of stopping at 100 rows per lookup.
