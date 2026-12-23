---
"@better-auth/core": patch
---

TikTok sign-in now applies `mapProfileToUser`. Previously, the option was accepted but never called, so custom fields and overrides were ignored.
