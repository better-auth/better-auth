---
"@better-auth/api-key": patch
---

With `fallbackToDatabase`, a reference with more keys than `defaultFindManyLimit` no longer gets a partial key list cached in secondary storage, so later lists stop missing keys.
