---
"better-auth": patch
---

Generic OAuth providers configured with `discoveryUrl` accept a new `idTokenSignedResponseAlg` option that names the algorithm the provider signs this client's ID tokens with. Setting it to `HS256`, `HS384`, or `HS512` lets sign-in verify ID tokens signed with the client secret, which previously always failed, and rejects tokens signed with any other algorithm. Without the option, ID tokens signed with the client secret stay rejected.
