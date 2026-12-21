---
"@better-auth/mcp": patch
---

Advertise stored `dpopBoundAccessTokensRequired` in MCP protected resource metadata.

`mcp()` now resolves its protected resource through the combined config and stored `oauthResource` lookup when building `/.well-known/oauth-protected-resource`, so an admin-set `dpopBoundAccessTokensRequired: true` is advertised in `dpop_bound_access_tokens_required` as well as enforced at token issuance.
