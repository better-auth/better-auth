---
"@better-auth/oauth-provider": patch
---

Opaque token introspection now merges custom claims from every resource bound to the token, rather than truncating resource lookups at `advanced.database.defaultFindManyLimit` (100 by default).
