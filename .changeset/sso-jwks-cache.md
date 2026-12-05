---
"@better-auth/sso": patch
---

Reuse fetched OIDC JWKS key sets between sign-ins instead of refetching the provider's keys on every callback, which reduces valid ID token failures when a JWKS fetch is slow. A token without `kid` that fails after a key rotation refreshes the keys once and retries.
