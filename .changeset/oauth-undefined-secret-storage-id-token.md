---
"@better-auth/oauth-provider": patch
---

The token endpoint now signs ID tokens when `disableJwtPlugin` is true and `storeClientSecret` is passed as `undefined`. Before, client authentication used the encrypted default but ID token signing did not, so the request failed with a server error.
