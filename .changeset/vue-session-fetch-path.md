---
"better-auth": patch
---

Fix the session endpoint URL passed to Nuxt's `useFetch` when the Vue client's configured `baseURL` or `basePath` ends in a trailing slash.
