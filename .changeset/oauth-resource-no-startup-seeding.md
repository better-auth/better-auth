---
"@better-auth/oauth-provider": minor
---

Stop seeding configured `resources` during plugin initialization and remove the `resourceSeedMode` and `resourceSeedScope` options.

`oauthProvider()` no longer performs database queries during `init`. Configured resources are read from plugin config on each request, and a configured resource gets a row in `oauthResource` only when a client is linked to it or an admin updates one of its omitted fields. Placeholder rows are marked with `configManaged: true`, so removing an entry from `resources` disables the linked resource instead of leaving it unrestricted. Introspection keeps reporting already-issued tokens as active until you call `adminDeleteOAuthResource` (APIs that verify JWTs locally accept them until they expire), or you can hand the resource over to admin management by calling `adminUpdateOAuthResource` with `disabled: false`. The placeholder stores no values from `resources`, so include `allowedScopes` and any other policy you still need in that request. Rows seeded by 1.7 have `configManaged: false` and keep their stored policy if removed from `resources`.

This adds an optional `configManaged` column to `oauthResource`. Run `npx auth@latest migrate`, or generate and apply the schema, before deploying. Remove `resourceSeedMode` and `resourceSeedScope` from your configuration, and update any code that expected rows to exist in `oauthResource` immediately after startup. `cachedResources` now caches found row lookups per database adapter rather than process-wide, and does not cache misses.
