---
"better-auth": patch
---

Reject `returned: false` user fields (including custom `fieldName` aliases) in admin `listUsers` filtering and sorting, and apply session output filtering to `impersonateUser` responses.
