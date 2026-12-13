---
"better-auth": patch
---

Responses from `/token`, `/list-sessions`, and `/get-session`, as well as responses returned early by a `before` hook on any no-store endpoint, now include `Cache-Control: no-store` and `Pragma: no-cache`.
