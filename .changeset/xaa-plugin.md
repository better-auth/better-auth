---
"@better-auth/xaa": patch
"@better-auth/oauth-provider": patch
---

Add the `@better-auth/xaa` plugin supporting Cross-App Access (XAA / ID-JAG) for both IdP Token Exchange and Resource Authorization Server JWT Bearer / JWT-DPoP grants, and widen `OAuthExtensionGrantHandler` to accept RFC 8693 Token Exchange responses (`OAuthTokenExchangeResponse`).
