---
"@better-auth/oauth-provider": minor
---

Include configured resources in admin list and get responses, and reject conflicting admin create, update, and delete calls on configured identifiers.

`adminListOAuthResources` and `adminGetOAuthResource` now return stored rows combined with configured `resources` entries, including entries without a stored row yet. A configured entry that fails validation is omitted from list, returns `404` from get and update, and does not fall back to its stored row. `adminCreateOAuthResource` and `adminDeleteOAuthResource` reject configured identifiers with `400 invalid_request` (remove the identifier from `resources` first, or set `disabled: true`). `adminUpdateOAuthResource` rejects any body field set explicitly in `resources` with `400 invalid_request` naming those fields, creates a `configManaged` placeholder row when updating omitted fields on a configured resource, and clears `configManaged` when setting `disabled: false` on a removed placeholder row.
