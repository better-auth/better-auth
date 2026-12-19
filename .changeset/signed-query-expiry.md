---
"@better-auth/oauth-provider": patch
---

Add `signedQueryExpiresIn` so the signed authorize query can outlive the authorization code without raising `codeExpiresIn`. It defaults to `codeExpiresIn`, so existing configurations are unchanged.
