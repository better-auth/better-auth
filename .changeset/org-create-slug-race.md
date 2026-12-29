---
"better-auth": patch
---

`/organization/create` now answers 400 `ORGANIZATION_ALREADY_EXISTS` when a concurrent request takes the same slug between the slug lookup and the insert. Such a request answered 500 with the database's unique constraint error before.
