---
"@better-auth/oauth-provider": patch
---

`verifyOAuthQueryParams` now also accepts the `secretConfig` from `auth.$context`, so a custom consent page can verify a query signed before a `secrets` rotation; passing a secret string keeps working.
