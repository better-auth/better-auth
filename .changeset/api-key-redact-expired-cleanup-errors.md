---
"@better-auth/api-key": patch
---

Report failed expired-key cleanup in `auth.api.deleteAllExpiredApiKeys` with a `FAILED_TO_DELETE_EXPIRED_API_KEYS` error object while logging the underlying adapter error internally.
