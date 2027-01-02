---
"@better-auth/i18n": patch
---

Translated errors keep the other fields of the original error body, such as `details.tryAgainIn` on a rate-limited API key. Previously only the code and messages were returned.
