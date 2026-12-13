---
"better-auth": patch
---

Better Auth now preserves custom user IDs and session tokens that look like ISO timestamps when it stores, refreshes, lists, and revokes sessions in secondary storage.

Users may need to sign in again if Better Auth cannot confirm the exact user ID or token for an older cached session.
