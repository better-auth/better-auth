---
"@better-auth/oauth-provider": minor
---

Honor an explicit `response_mode=fragment` on every authorization error redirect. Previously only the general validation path honored it, and `beforeAuthorization` refusals, `prompt=none`, the account and signup redirects, hook `APIError`s, an unsatisfied ACR and a required consent all returned the error in the query regardless of the requested response mode. Requests that omit `response_mode` or send `response_mode=query` are unchanged.
