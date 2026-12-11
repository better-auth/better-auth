---
"better-auth": patch
---

Fix SvelteKit auth routing when the base URL includes the auth path or ends in a slash. An empty `basePath` keeps the default route prefix for origin-only URLs, and `"/"` matches routes at the root. Dynamic base URLs use the fallback mount when the request host does not match `allowedHosts`.
