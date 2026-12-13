---
"@better-auth/api-key": patch
---

The API key session hook no longer overwrites request `body`, `query`, or `headers` transformed by earlier `hooks.before` middleware.
