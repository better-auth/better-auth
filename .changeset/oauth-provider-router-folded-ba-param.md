---
"@better-auth/oauth-provider": patch
---

Handle signed OAuth queries whose repeated `ba_param` (and repeated `resource`) keys were folded into JSON arrays by routers such as TanStack Router, so `oauthProviderClient` and `/oauth2/continue` verify the signature without returning `invalid_signature`.
