---
"@better-auth/oauth-provider": patch
---

Await `resolveIntrospectionSub()` inside `/oauth2/introspect` so asynchronous errors during subject resolution are caught by the endpoint's `token_type_hint` fallback and error handling.
