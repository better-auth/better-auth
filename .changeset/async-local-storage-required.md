---
"@better-auth/core": minor
---

Better Auth now requires `AsyncLocalStorage` on the server. Upgrade all copies of `@better-auth/core` together, restart the server, and check that your server bundle can access the runtime's `AsyncLocalStorage`. The browser auth client does not require this API.
