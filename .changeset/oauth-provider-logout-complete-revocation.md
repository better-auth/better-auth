---
"@better-auth/oauth-provider": patch
---

Session-end OAuth logout now revokes every active access token and every refresh token issued without `offline_access` on the session, and sends back-channel logout notifications to every affected client that registered a back-channel logout URI, rather than stopping at the default query limit of 100. Refresh tokens issued with `offline_access` still survive logout, as before.
