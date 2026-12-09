---
"@better-auth/oauth-provider": patch
---

Resources that 1.8.0-beta.11 through 1.8.0-beta.13 stored without scopes now deny every scope with `invalid_scope` until you set `allowedScopes: null` on them. Those betas also let a resource that 1.7 stored with an empty `allowedScopes` allow every scope. That resource now denies every scope again, as it did in 1.7. An empty list stored at an unknown `policyVersion`, or a stored value that is not a list, also denies every scope. Admin reads return `[]` for a resource that denies every scope this way, and `null` for a resource with no restriction. See the 1.8 upgrade guide for how to find and restore affected resources.
