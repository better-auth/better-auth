---
"@better-auth/oauth-provider": patch
---

New pairwise OAuth clients and changes to their redirect URIs now require a non-loopback host. Existing clients with a host keep their subjects across the upgrade, including loopback clients whose redirect URIs stay unchanged.

If the first redirect URI has no host, move all redirects to one HTTPS host and port before upgrading. The new host changes each user's `sub`, so migrate the client's account mappings as well.

Without a host, OpenID authorization, ID token issuance, UserInfo, and introspection of user tokens return `invalid_request`. Introspection needs a host even for tokens issued without `openid`. Clients can still request a scope that excludes `openid` and use the client credentials flow.
