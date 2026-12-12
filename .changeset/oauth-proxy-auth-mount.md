---
"better-auth": patch
---

Use the preview auth mount for OAuth proxy callbacks and for provider redirects when the production URL is an origin. Provider authorization and token exchange use the same redirect URI when the mount ends in a slash.
