---
"@better-auth/oauth-provider": patch
---

Consent now loads every matching row with `findAll` instead of paging `findMany`, so a concurrent delete can no longer skip a later page.
