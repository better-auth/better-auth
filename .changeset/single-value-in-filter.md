---
"better-auth": patch
---

Filtering with `in` or `not_in` and a one-item list now works from the client in admin `listUsers` and organization `listMembers`. Previously, `listUsers` returned no users and `listMembers` failed with a server error.
