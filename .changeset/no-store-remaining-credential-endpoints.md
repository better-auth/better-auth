---
"better-auth": patch
"@better-auth/api-key": patch
---

Send `Cache-Control: no-store` and `Pragma: no-cache` headers on responses from `/multi-session/list-device-sessions`, `/one-time-token/generate`, `/admin/list-user-sessions`, and `/api-key/create`.
