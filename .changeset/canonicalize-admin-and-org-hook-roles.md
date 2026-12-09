---
"better-auth": patch
---

Canonicalize `adminRoles` entries against configured role keys at admin plugin initialization, trim target user role tokens in `impersonateUser`, and normalize role strings returned by `beforeUpdateMemberRole` and `beforeCreateInvitation` organization hooks.
