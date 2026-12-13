---
"better-auth": patch
---

Returning `false` from `databaseHooks.account.create.before` now aborts account creation across email sign-up, OAuth sign-up, ID-token account linking, password setup and reset, admin user creation, and SIWE without leaving orphaned users or issuing sessions.
