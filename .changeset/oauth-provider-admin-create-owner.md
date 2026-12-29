---
"@better-auth/oauth-provider": patch
---

Allow `adminCreateOAuthClient` to set the client owner explicitly with `user_id` or `reference_id`. When neither is given, the owner still comes from `clientReference` or the signed-in user.
