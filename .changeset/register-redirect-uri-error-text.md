---
"@better-auth/oauth-provider": patch
---

Client registration without `redirect_uris` now reports that redirect URIs are required for the `authorization_code` grant type. The previous message also named the implicit grant, which the provider does not support.
