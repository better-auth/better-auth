---
"@better-auth/passkey": patch
---

`useListPasskeys()` now refreshes when the active account changes through `multiSession.setActive`, `admin.impersonateUser` or `admin.stopImpersonating`, instead of still showing the previous account's passkeys.
