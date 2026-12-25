---
"@better-auth/oauth-provider": patch
"@better-auth/mcp": patch
---

Add `dpop: false` to the OAuth provider and MCP plugin. With it, clients get plain bearer tokens, and the server no longer advertises DPoP, for APIs that do not verify DPoP proofs.
