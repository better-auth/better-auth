---
"@better-auth/oauth-provider": patch
---

The `serverContext` docs for `issueAuthorizationCode` now list every callback that reads it on code redemption: the `beforeTokenIssuance` and `customTokenResponseFields` options, and a provider extension's `beforeTokenIssuance` and `tokenResponseFields`. They previously said `customTokenResponseFields` was the only reader.
