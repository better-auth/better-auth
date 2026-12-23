---
"better-auth": patch
---

Disabling two-factor authentication now deletes every `twoFactor` row for the user on adapters whose `delete` only affects one row, such as MongoDB and custom adapters with the same behavior.
