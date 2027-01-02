---
"better-auth": patch
---

Sign-in with providers that answer with `form_post` (such as Apple) now continues on the provider's configured `redirectURI` instead of `baseURL`, so the flow no longer fails with `state_mismatch` when the app proxies auth from another origin.
