---
"better-auth": patch
---

With secondary storage, `revokeSession` now works for custom user IDs that look like ISO timestamps.

Users may need to sign in again if Better Auth cannot confirm the exact user ID for an older cached session.
