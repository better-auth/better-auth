---
"better-auth": patch
---

Admin `updateUser` no longer rejects a user's unchanged username as already taken when the username plugin is enabled. Giving another user the acting admin's username now returns `USERNAME_IS_ALREADY_TAKEN` instead of a database error.
