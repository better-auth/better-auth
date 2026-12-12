---
"better-auth": minor
---

`auth.api.verifyJWT` now returns `{ payload: null }` when the expected issuer or audience is missing. Configure `baseURL` or set both `jwt.issuer` and `jwt.audience` in the JWT plugin. With a dynamic `baseURL`, pass `headers: request.headers` or `request` to direct calls, or configure `baseURL.fallback`.
