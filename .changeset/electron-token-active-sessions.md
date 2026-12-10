---
"@better-auth/electron": patch
---

Electron sign-in token exchange no longer fails with `INVALID_TOKEN` when a user has accumulated many expired sessions.
