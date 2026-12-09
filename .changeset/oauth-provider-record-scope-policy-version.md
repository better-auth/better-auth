---
"@better-auth/oauth-provider": patch
---

Admin updates and `merge` seeds that set a resource's `allowedScopes` now also record `policyVersion: 1`, the format in which an empty list denies every scope. A resource that you block with `allowedScopes: []` while upgrading to 1.8 then stays blocked when a 1.8 instance reads it.
