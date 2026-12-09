---
"@better-auth/sso": patch
---

`GET /sso/providers` no longer omits the signed-in user's providers once the `ssoProvider` table holds more than 100 rows.
