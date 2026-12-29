---
"better-auth": patch
---

The organization plugin has a new server-only method, `auth.api.listUserMemberships`. It lists the organizations a user belongs to, with the user's role in each one, from a user ID and without a session.
