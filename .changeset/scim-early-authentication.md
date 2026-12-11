---
"@better-auth/scim": patch
---

SCIM User and Group endpoints now authenticate bearer credentials and verify required scopes before checking media types or reading and normalizing HTTP request bodies. Because SCIM write endpoints defer HTTP body reading until authentication succeeds, generic `hooks.before` handlers that run before the SCIM plugin receive an unset `ctx.body` on HTTP requests; read from a clone of `ctx.request` or move body-dependent logic to a hook that runs after the SCIM plugin.
