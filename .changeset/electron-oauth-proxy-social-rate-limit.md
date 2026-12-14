---
"@better-auth/electron": patch
---

`GET /electron/init-oauth-proxy` now enforces the resolved `/sign-in/social` rate-limit rule and shared bucket before dispatching social sign-in, while preserving the client's trusted rate-limit identity and keeping forwarded sign-in headers stripped.
