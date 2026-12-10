---
"@better-auth/oauth-provider": minor
---

Apply configured `resources` fields with precedence over stored `oauthResource` rows on every request.

Fields set explicitly in `resources` now override stored values at read time, while omitted fields inherit from the stored row and stay editable through `adminUpdateOAuthResource`. String entries, including the one `mcp()` adds automatically, set no fields, so existing admin edits keep applying. To keep managing a field through the admin endpoints, leave it out of `resources`.
