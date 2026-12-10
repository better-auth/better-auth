---
"better-auth": patch
---

Generic OAuth providers configured with `discoveryUrl` now accept an `idTokenSignedResponseAlg` option (`"HS256" | "HS384" | "HS512"`) to verify symmetric ID tokens with `clientSecret`. Enabled providers are treated as OIDC, require an `id_token` on callback, require only a discovery `issuer` (no `jwks_uri`), require an exact single-client `aud` and reject a mismatched `azp` when present, refuse client-submitted ID tokens on `signIn.social` and `linkSocial`, reject tokens signed with any other algorithm, and throw at initialization on invalid static configuration (missing `discoveryUrl`, unsupported algorithm, or a missing or too-short `clientSecret`). Without `idTokenSignedResponseAlg`, ID tokens signed with the client secret stay rejected even when discovery lists them.
