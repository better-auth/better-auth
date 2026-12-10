---
"@better-auth/oauth-provider": minor
---

Apply configured `resources` fields with precedence over stored `oauthResource` rows on every request.

Fields set explicitly in `resources` now override stored values at read time, while omitted fields inherit from the stored row and stay editable through `adminUpdateOAuthResource`. String entries, including the one `mcp()` adds automatically, set no fields, so existing admin edits keep applying. An entry with an unsupported `accessTokenFormat`, or an identifier your `identifierValidator` rejects, fails closed (`invalid_target`) instead of falling back to any stored row. Before upgrading from 1.7, compare `adminListOAuthResources` with `resources`, and copy any stored override you want to keep into `resources` or remove that field from `resources`.
