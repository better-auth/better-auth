---
"@better-auth/sso": patch
---

OIDC sign-ins now reuse the identity provider's signing keys for up to 10 minutes instead of fetching them on every callback, so a slow key endpoint no longer fails a valid sign-in with `token_not_verified`. Each auth instance keeps its own keys. A token with an unknown `kid`, or a token without a `kid` that fails against the kept keys, fetches them again at most once every 30 seconds, so a withdrawn key keeps verifying for up to 10 minutes.
