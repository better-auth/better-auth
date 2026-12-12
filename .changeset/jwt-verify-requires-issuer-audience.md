---
"better-auth": minor
---

`auth.api.verifyJWT` now returns `{ payload: null }` when the expected issuer or audience is missing. Configure `baseURL` or set both `jwt.issuer` and `jwt.audience` in the JWT plugin.
