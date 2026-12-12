---
"better-auth": patch
---

Better Auth now preserves custom user IDs that look like ISO timestamps when it stores, refreshes, lists, and revokes sessions in secondary storage. Session tokens returned as strings also keep their exact spelling.

Users may need to sign in again if Better Auth cannot confirm the exact user ID for an older cached session.
