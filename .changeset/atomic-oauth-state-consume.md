---
"better-auth": patch
---

Concurrent OAuth callbacks that arrive with the same `state` no longer both complete when using database-backed OAuth state: the stored state is now consumed atomically, so a duplicate callback reports a state mismatch instead of reusing the same single-use state.
