---
"@better-auth/scim": patch
---

Projects that enable `exactOptionalPropertyTypes` can use the `scim()` plugin again. Adding the plugin to `betterAuth()` failed to type-check with a TS2322 error because the managed-connection tables did not satisfy the plugin schema type.
