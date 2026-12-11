---
"@better-auth/core": patch
"@better-auth/oauth-provider": patch
---

On Cloudflare D1, OAuth session-end logout now revokes every eligible token and notifies every back-channel logout client instead of skipping revocation or notifications once a session reaches 100 unrevoked tokens or 99 clients. Batched `in` queries now stay within D1's limit of 100 bound parameters per statement.
