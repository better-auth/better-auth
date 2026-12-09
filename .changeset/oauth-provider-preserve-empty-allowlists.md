---
"@better-auth/oauth-provider": patch
---

Existing empty resource scope allowlists continue to deny every scope after upgrading. Admin reads show these policies as `[]` and unrestricted policies as `null`. If you ran 1.8.0-beta.11 through 1.8.0-beta.13, unrestricted resources stored as empty lists at policy version 1 now fail closed with `invalid_scope` until re-saved with `allowedScopes: null`.
