---
"@better-auth/sso": patch
---

OIDC sign-ins now reuse the identity provider's signing keys for up to 10 minutes instead of fetching them on every callback, so after the first successful fetch, a slow key endpoint no longer fails valid sign-ins with `token_not_verified`. Each auth instance keeps its own keys. A token with an unknown `kid`, or a token whose signature fails against the kept keys, fetches them again once the previous fetch is at least 30 seconds old, so a withdrawn key keeps verifying for up to 10 minutes.
