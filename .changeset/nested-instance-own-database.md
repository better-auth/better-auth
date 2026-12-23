---
"better-auth": patch
"@better-auth/core": patch
---

Calling another auth instance's `auth.api` from a hook now uses that instance's own database. Before, users created this way were saved to the calling instance's database, and `getSession` returned `null` for valid sessions of the other instance.
