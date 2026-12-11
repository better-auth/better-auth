---
"better-auth": patch
---

Return a standard `INTERNAL_SERVER_ERROR` response (and reject server `auth.api` calls with an `APIError` preserving the underlying error on `cause`) from `/revoke-other-sessions` and `/revoke-session` when session store operations fail, while logging the underlying error internally. `APIError` instances thrown by session `delete.before` database hooks on `/revoke-session`, `/revoke-sessions`, and `/revoke-other-sessions` now preserve their status and error body instead of returning `500`.
