---
"better-auth": patch
---

`APIError`s thrown from `hooks.before` now pass through `hooks.after` so plugins such as `@better-auth/i18n` translate them, and `auth.api.*` calls with `asResponse: true` return the error `Response` instead of rejecting.
