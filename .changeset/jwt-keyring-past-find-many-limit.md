---
"better-auth": patch
---

JWT signing, the JWKS endpoint, and token verification now keep working when the `jwks` table holds more rows than `advanced.database.defaultFindManyLimit` (100 by default). Previously, once the table passed that limit, signing minted a new key on every call, `GET /jwks` returned an empty key set, and the plugin could not verify tokens signed by keys outside the default page.
