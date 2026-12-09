---
"@better-auth/oauth-provider": minor
---

The OAuth provider no longer uses the `oauthClientAssertion` table. Used `private_key_jwt` assertion IDs are recorded in the shared `reservation` table instead. After every instance runs 1.8, you can drop `oauthClientAssertion`.
