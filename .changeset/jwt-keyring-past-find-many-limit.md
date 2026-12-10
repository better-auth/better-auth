---
"better-auth": patch
---

JWT signing, `GET /jwks`, and token verification keep working when the `jwks` table holds more than 100 keys, and `/jwks` now publishes at most the newest 1,000 keys in the grace period plus each configured algorithm's signing key and up to 100 of the oldest keys without an expiry. Previously, once the table passed `advanced.database.defaultFindManyLimit` (100 by default), signing minted a new key on every call, `GET /jwks` returned an empty key set, and the plugin could not verify tokens signed by keys outside the default page. Deployments that already accumulated extra keys can delete keys older than their longest token lifetime, except the newest key per algorithm and keys pinned through `oauthResource.signingKeyId`.
