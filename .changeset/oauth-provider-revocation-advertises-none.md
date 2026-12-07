---
"@better-auth/oauth-provider": patch
---

Discovery metadata now lists `none` in `revocation_endpoint_auth_methods_supported` whenever the token endpoint list includes it. `/oauth2/revoke` already accepted public clients sending only their `client_id`, but clients that follow RFC 8414 read the old list and concluded they could not revoke their own tokens.
