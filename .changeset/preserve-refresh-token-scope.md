---
"@better-auth/oauth-provider": patch
---

Preserve the original refresh token scopes across rotated refresh tokens when refreshing with a narrower `scope` parameter per RFC 6749 Section 6, allowing post-session-expiry refreshes that narrow `scope` (or filter it via resource `allowedScopes`) to succeed instead of failing with `invalid_grant`.
