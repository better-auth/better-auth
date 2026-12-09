---
"@better-auth/oauth-provider": patch
---

A resource that 1.7 stored with an empty `allowedScopes` denies every scope again, as it did in 1.7. 1.8.0-beta.11 through 1.8.0-beta.13 let such a resource allow every scope. Resources that those betas stored without scopes now also deny every scope with `invalid_scope` until you set `allowedScopes: null` on them. An empty list stored at an unknown `policyVersion`, or a stored value that is not a list, denies every scope too. Admin reads return `[]` for a resource that denies every scope this way, and `null` for a resource with no restriction. See the 1.8 upgrade guide for how to find and restore affected resources.
