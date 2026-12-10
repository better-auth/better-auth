---
"better-auth": patch
---

Generic OAuth providers configured with `discoveryUrl` can now verify ID tokens signed with the client secret by setting `idTokenSignedResponseAlg` to `"HS256"`, `"HS384"`, or `"HS512"`. Without the option, these tokens stay rejected even when discovery lists them.
