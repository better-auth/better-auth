---
"@better-auth/core": patch
---

For custom adapters without a native `incrementOne`, a call whose row stops matching during the last retry now returns `null` instead of throwing a contention error.
