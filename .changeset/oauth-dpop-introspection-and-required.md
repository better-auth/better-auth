---
"@better-auth/core": patch
"@better-auth/mcp": patch
---

`verifyAccessTokenRequest` now preserves locally verified DPoP `cnf.jkt` confirmation across remote introspection (rejecting conflicting `jkt` values) and accepts an optional `dpop.required` flag to reject unbound bearer tokens, derived automatically by `requireMcpAuth` when the matching resource configured in `oauthProvider({ resources })` or `mcp({ resources })` sets `dpopBoundAccessTokensRequired: true`.
