---
"better-auth": patch
---

Decide `Secure` and the `__Secure-` cookie prefix from the request when `advanced.useSecureCookies` is `"auto"` or a function, so one instance can serve an `https` origin and a plain `http` origin without losing the session on one of them.
