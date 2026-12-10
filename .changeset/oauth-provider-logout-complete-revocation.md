---
"@better-auth/oauth-provider": patch
---

Session-end OAuth logout now revokes every active access and non-`offline_access` refresh token on the session and sends back-channel logout notifications to every affected client, rather than stopping at the default query limit of 100.
