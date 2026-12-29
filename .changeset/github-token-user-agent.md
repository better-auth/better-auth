---
"@better-auth/core": patch
---

GitHub sign-in and token refresh now send the same User-Agent as profile requests, even on runtimes that omit it by default.
