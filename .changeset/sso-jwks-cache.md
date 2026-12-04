---
"@better-auth/sso": patch
---

Reuse fetched OIDC JWKS key sets between sign-ins instead of refetching the provider's keys on every callback, so a slow JWKS fetch no longer rejects a valid ID token.
