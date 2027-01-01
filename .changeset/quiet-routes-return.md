---
"better-auth": patch
---

Next.js App Router deployments can pass the Next.js `basePath` to `toNextJsHandler` to prevent 404 responses when Next.js strips the prefix from auth requests.
