---
"@better-auth/sso": patch
---

SSO sign-in now trims the lookup domain from `email` or `domain` and retries the exact provider lookup in lowercase when mixed-case input misses, so addresses such as `Alice@Acme.com` match providers stored as `acme.com` on case-sensitive databases without breaking providers stored with mixed-case domains. The original `email` casing is still preserved for OIDC `login_hint`.
