---
"@better-auth/api-key": patch
---

Export a standalone `verifyApiKey` helper from `@better-auth/api-key/verify` (and `@better-auth/api-key`) so serverless and edge runtimes can verify API keys with an adapter or secondary storage and plugin options without constructing a full Better Auth instance.
