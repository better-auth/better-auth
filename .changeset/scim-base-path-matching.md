---
"@better-auth/scim": patch
---

Scoped SCIM `onRequest` and hook path matching to the mounted Better Auth `basePath` with segment boundaries so unrelated paths containing `/scim/v2/` are left untouched.
