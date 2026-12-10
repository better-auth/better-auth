---
"better-auth": patch
---

Generic OAuth providers configured with `discoveryUrl` now accept an `idTokenSignedResponseAlg` option (`IdTokenSigningAlgorithm`) that pins the algorithm used to verify ID tokens and enables `HS256`, `HS384`, and `HS512` verification with the client secret. Pinned providers are treated as OIDC, require an `id_token` on callback, throw at initialization on invalid static configuration (missing `discoveryUrl`, or a missing or too-short `clientSecret` for `HS256`, `HS384`, or `HS512`), and reject tokens signed with any other algorithm. Symmetric (`HS256`, `HS384`, `HS512`) providers require only a discovery `issuer` (no `jwks_uri`), require an exact single-client `aud` and matching `azp`, and refuse client-submitted ID tokens on `signIn.social` and `linkSocial`. Without `idTokenSignedResponseAlg`, ID tokens signed with the client secret stay rejected even when discovery lists them.
