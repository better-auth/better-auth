---
"@better-auth/sso": patch
---

OIDC sign-ins now reuse the identity provider's signing keys instead of fetching them on every callback. Once the keys are fetched, a slow key endpoint no longer fails valid sign-ins with `token_not_verified`. After a key rotation, a withdrawn key keeps verifying for up to 10 minutes, and tokens signed with a new key can fail for up to 30 seconds.
