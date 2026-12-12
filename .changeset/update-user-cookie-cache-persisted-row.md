---
"better-auth": patch
---

`updateUser` and immediate `changeEmail` now refresh the session cookie cache from the persisted user row and avoid writing unpersisted request fields into the session cookie. Vetoed `updateUser` updates still reject with `FAILED_TO_UPDATE_USER`.
