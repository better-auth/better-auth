---
"@better-auth/oauth-provider": patch
---

Consent now loads every matching row with `findAll` instead of paging `findMany`. Duplicate consent rows past the default `findMany` limit are no longer dropped, and a concurrent delete can no longer skip a later page.
