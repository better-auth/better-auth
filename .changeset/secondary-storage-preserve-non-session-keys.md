---
"better-auth": patch
---

Deleting sessions now preserves unrelated entries in shared `secondaryStorage`, including two-factor verification markers and attempt counters.
