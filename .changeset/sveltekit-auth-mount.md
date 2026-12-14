---
"better-auth": patch
---

Fix SvelteKit auth route matching when `baseURL` includes an embedded auth path, ends in a slash, or comes from environment variables, while preserving app routing when `basePath` is empty and matching dynamic fallback mounts.
