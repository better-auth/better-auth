---
"@better-auth/scim": minor
---

Add `groups.maxMembers` to cap SCIM Group membership. The default remains 1,000 unique members. Set `null` to disable the count cap. Requests and responses that exceed the cap now return `413` instead of `400` or `500`.
