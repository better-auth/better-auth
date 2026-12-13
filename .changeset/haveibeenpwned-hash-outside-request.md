---
"better-auth": patch
---

`password.hash` from `auth.$context` no longer throws "No auth context found" outside a request when `haveIBeenPwned` is enabled, such as in a seed or migration script. Those passwords are hashed without a breach check, the same as on any path the plugin does not check.
