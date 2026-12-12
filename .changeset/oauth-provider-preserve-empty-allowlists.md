---
"@better-auth/oauth-provider": patch
---

A resource that 1.7 stored with an empty `allowedScopes` denies every scope again, as it did in 1.7. 1.8.0-beta.11 through 1.8.0-beta.13 let it allow every scope. Resources that those betas stored without scopes also deny every scope now, including the one `mcp()` adds. `adminListOAuthResources` shows them with `allowedScopes: []`, as it does resources that 1.7 stored to deny every scope. For each one you meant to leave unrestricted, call `adminUpdateOAuthResource` with `allowedScopes: null`.
