---
"better-auth": patch
---

Return a standard `INTERNAL_SERVER_ERROR` response (and reject server `auth.api` calls with an `APIError` preserving the underlying error on `cause`) from `/revoke-other-sessions`, `/revoke-session`, `/revoke-sessions`, and `/list-sessions` when session store operations fail, while logging the underlying error internally. `APIError` instances thrown by session store operations or `delete.before` database hooks on `/revoke-session`, `/revoke-sessions`, `/revoke-other-sessions`, and `/list-sessions` now preserve their status and error body instead of returning `500`.
