---
"better-auth": patch
---

Concurrent OAuth callbacks that arrive with the same `state` no longer both complete: the stored state is now consumed atomically, so a duplicate callback reports a state mismatch instead of reusing the same single-use state.
