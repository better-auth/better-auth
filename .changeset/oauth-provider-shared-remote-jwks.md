---
"@better-auth/oauth-provider": minor
---

Route `private_key_jwt` remote `jwks_uri` verification through Better Auth's shared bounded remote JWKS loader and isolate remote JWKS caches per `oauthProviderResourceClient()` instance.

- Preserves per-provider 500-entry LRU bounds, `validatePublicClientJwks`, `validateJwksUri` trust checks on every verification including cache hits, the 64 KiB streaming cap, redirect refusal, the two-tier `jwksStaleIfError` transient/terminal failure policy, and the 60-second miss cooldown.
- Removes cross-request shared in-flight fetch promises so a hung fetch in one request cannot block another, and measures the 60-second cooldown from the last fetch or refetch attempt (breaking for immediate post-fetch key rotations).
- Gives each `oauthProviderResourceClient()` and each `oauthProvider()` instance (for `jwks.remoteUrl` lookups in introspection, revocation, and logout) its own bounded remote JWKS cache.
