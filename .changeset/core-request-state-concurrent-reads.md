---
"@better-auth/core": patch
---

Concurrent reads of the same request state now share one initialization, and a value set while initialization is pending remains available to later reads.
