---
"@better-auth/oauth-provider": patch
---

Refreshing an OAuth grant authorized without a `resource` parameter no longer pins rotated refresh tokens to the first requested resource. Clients can now rotate across other allowed resources or refresh without `resource` to obtain a default token, while grants created via `provider.issueTokens()` without `originalResources` remain bound to their issued resources.
