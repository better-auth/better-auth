---
"better-auth": patch
---

Deleting a verification by identifier now removes every matching row on adapters whose `delete` only affects one row, such as MongoDB and custom adapters with the same behavior. Verification `delete` database hooks now run once per deleted row.
