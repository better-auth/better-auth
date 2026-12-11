---
"better-auth": patch
---

`updateUser` and immediate `changeEmail` now refresh the session cookie cache from the persisted user row and avoid writing unpersisted request fields into the session cookie when an update is vetoed.
