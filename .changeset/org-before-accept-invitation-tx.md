---
"better-auth": patch
---

`beforeAcceptInvitation` now runs inside the same database transaction as organization and team membership creation, so writes performed in the hook roll back if accepting the invitation fails on adapters that support transactions.
