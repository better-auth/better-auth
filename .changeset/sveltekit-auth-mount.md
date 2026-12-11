---
"better-auth": patch
---

Fix SvelteKit auth routing when the base URL includes the auth path, ends in a slash, or mounts auth at the root. Dynamic base URLs use the fallback mount when the request host does not match `allowedHosts`.
