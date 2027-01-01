---
"@better-auth/core": patch
"better-auth": patch
---

The `user`, `session`, `account`, and `verification` options now accept `indexes`, so you can add table-level indexes such as `user: { indexes: [{ fields: ["createdAt"] }] }` without writing a plugin. They are merged with the indexes plugins declare for the same table.
