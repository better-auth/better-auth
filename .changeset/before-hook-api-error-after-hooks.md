---
"better-auth": patch
---

Errors thrown from `hooks.before` (such as `USERNAME_IS_ALREADY_TAKEN` from the `username` plugin) are now translated by plugins like `@better-auth/i18n`, and `auth.api.*` calls with `asResponse: true` return the error `Response` instead of rejecting. On HTTP requests these errors still reach `onAPIError.onError`, and the response keeps the cookies and headers the hooks set.
