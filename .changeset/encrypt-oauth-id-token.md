---
"better-auth": patch
---

`account.encryptOAuthTokens` now encrypts the ID token stored on OAuth accounts, as it already did for access and refresh tokens. ID tokens saved in plain text before this release still work and are replaced with encrypted values the next time the provider issues a new one.

Code that reads `account.idToken` from the database, a database hook, or `getAccountCookie` while the option is on now receives the encrypted value; decrypt it as you already do `accessToken`, for example with `decryptOAuthToken` from `better-auth/oauth2`.
