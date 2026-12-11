---
"better-auth": patch
---

CAPTCHA verification now derives the auth base path from the resolved `baseURL` instead of `options.basePath`, and skips requests outside that mount instead of sending them for verification. Previously, deployments that included a custom path in `baseURL` (or `BETTER_AUTH_URL`) without a matching `basePath`, used a dynamic `baseURL` fallback with a path, or omitted a leading slash on `basePath` could skip CAPTCHA verification on protected routes.
