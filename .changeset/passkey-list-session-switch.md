---
"@better-auth/passkey": patch
---

`useListPasskeys()` now refetches when the active session changes, so switching accounts with `multiSession.setActive()` or impersonating a user with the admin plugin no longer shows the previous user's passkeys.
