---
"@better-auth/oauth-provider": patch
---

New pairwise OAuth clients and changes to their redirect URIs now require a non-loopback host. Existing clients with a host keep their subjects across the upgrade, including loopback clients whose redirect URIs stay unchanged.

If the first redirect URI has no host, choose one non-loopback hostname and port before upgrading. Replace the entire redirect list with HTTPS URLs that use that hostname and port. Otherwise, OpenID authorization returns `invalid_request` before issuing a code. Token, UserInfo, and introspection requests that need a pairwise subject also return `invalid_request`. This includes introspection of user tokens issued without `openid`. The new host changes each user's `sub`, so migrate the client's account mappings as well.
