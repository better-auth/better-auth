---
"better-auth": patch
"@better-auth/api-key": patch
---

Propagate adapter/DB failures from `getSessionFromCtx` and `verifyApiKey` instead of turning them into 401 / invalid credentials
