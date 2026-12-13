---
"better-auth": patch
---

JWT signing, `GET /jwks`, and token verification keep working when the `jwks` table holds more keys than `advanced.database.defaultFindManyLimit` (100 by default), and `/jwks` now publishes at most the newest 1,000 keys inside the grace period. When that limit is reached, it also publishes each algorithm's signing key and up to 100 of the oldest keys without an expiry. Previously, signing minted a new key on every call and `GET /jwks` returned an empty key set. Deployments that already accumulated extra keys can delete keys older than their longest token lifetime, except the newest key per algorithm and keys pinned through `oauthResource.signingKeyId`.
