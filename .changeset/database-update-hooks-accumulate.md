---
"better-auth": patch
---

`update.before` and `updateMany.before` database hooks now receive a shallow copy of the accumulated payload from earlier hooks (so hooks must return `{ data }` to modify fields), and `create.before`, `update.before`, and `updateMany.before` hooks preserve omitted fields, remove keys explicitly set to `undefined`, and tolerate `null` returns.
