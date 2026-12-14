---
"better-auth": patch
---

`updateUser` and immediate `changeEmail` now refresh the session cookie cache from the persisted user row and reject vetoed updates instead of writing unpersisted request fields into the session cookie.
