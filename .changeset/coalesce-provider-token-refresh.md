---
"better-auth": patch
---

Concurrent `getAccessToken` and `refreshToken` calls for an account with an expired access token no longer fail with `FAILED_TO_GET_ACCESS_TOKEN` or `FAILED_TO_REFRESH_ACCESS_TOKEN` on providers that rotate refresh tokens. One call refreshes with the provider and the others reuse its result, including across server instances that share a database. This needs database-backed verification storage. Setups that store verification values only in secondary storage keep the previous behavior, and the in-memory adapter coordinates concurrent calls on a best-effort basis.
