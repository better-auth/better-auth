---
"@better-auth/oauth-provider": patch
---

New pairwise OAuth clients and changes to their redirect URIs now require a non-loopback host. Existing clients with a host keep their subjects across the upgrade.

If the first redirect URI has no host, replace all hostless redirects with HTTPS URLs on the same host and port before upgrading. Otherwise, token issuance and UserInfo requests that need a pairwise subject fail. Changing the hostname or port changes each user's `sub`, so migrate the client's account mappings as well.
