---
"better-auth": patch
---

`revokeSession`, `admin.revokeUserSession`, `multiSession.setActive`, and `multiSession.revoke` now accept a `sessionId` in place of the session token. `admin.revokeUserSession` also needs the `userId` with it.
