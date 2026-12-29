---
"@better-auth/oauth-provider": patch
"@better-auth/mcp": patch
---

Add `dpop: false` to the OAuth provider and MCP plugin, for APIs that do not verify DPoP proofs. New grants then get plain bearer tokens, and the server no longer advertises DPoP. A refresh token that is already DPoP-bound still returns bound tokens.
