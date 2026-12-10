---
"@better-auth/oauth-provider": patch
---

A resource that 1.7 stored with an empty `allowedScopes` denies every scope again, as it did in 1.7. 1.8.0-beta.11 through 1.8.0-beta.13 let it allow every scope. Resources that those betas stored without scopes also deny every scope now. To restore one, call `adminUpdateOAuthResource` with `allowedScopes: null`. `adminListOAuthResources` shows the affected resources with `allowedScopes: []`, including the one `mcp()` adds.
