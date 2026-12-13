---
"@better-auth/oauth-provider": patch
---

`/oauth2/revoke` now treats `token_type_hint` as a lookup order per RFC 7009 §2.1 and extends the search to the other supported token type when the hinted lookup misses.
