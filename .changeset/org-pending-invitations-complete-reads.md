---
"better-auth": patch
---

Pending invitation lookups now read every pending invitation, so expired rows past the default query limit cannot hide an active pending invitation when re-inviting or resending.
