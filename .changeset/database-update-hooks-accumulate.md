---
"better-auth": patch
---

Each database update hook now receives the changes made by earlier hooks, including in-place edits.

For single and bulk updates, a hook can delete a field to omit it from the write. If the hook also returns `{ data }`, the returned fields take precedence over its edits. Create and update hooks skip fields set to `undefined` and tolerate a `null` return.
