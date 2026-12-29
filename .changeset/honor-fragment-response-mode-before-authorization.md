---
"@better-auth/oauth-provider": minor
---

Honor the derived response mode on every authorization error redirect. Previously only the general validation path derived it, and `beforeAuthorization` refusals, `prompt=none`, the account and signup redirects, hook `APIError`s, an unsatisfied ACR and a required consent all returned the error in the query. The mode is now derived the same way everywhere: an explicit `response_mode` when sent, otherwise fragment for implicit/hybrid response types, otherwise query. Authorization-code requests that omit `response_mode`, and requests that explicitly send `response_mode=query`, are unchanged. Unsupported `response_mode` values are now rejected during authorization-request validation, before `beforeAuthorization` hooks run, so the exposed `"query" | "fragment"` type matches the values hooks can receive.
