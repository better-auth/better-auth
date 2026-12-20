---
"@better-auth/scim": minor
---

Add `groups.maxMembers` to limit unique members in a SCIM Group. The default remains 1,000. Set `null` to disable the limit. Exceeding it returns `413`.
