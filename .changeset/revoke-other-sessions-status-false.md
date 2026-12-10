---
"better-auth": patch
---

`revokeOtherSessions` now returns `{ status: false }` when a targeted session remains active (for example, after a `session.delete.before` hook veto) and continues revoking remaining sessions if deleting one session fails.
