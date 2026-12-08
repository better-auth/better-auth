---
"@better-auth/core": patch
---

`incrementOne` now rejects a call that both increments and sets the same field, or that passes a delta that is not a finite number, before it writes anything. Adapters used to disagree on which assignment won.
