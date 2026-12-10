---
"@better-auth/oauth-provider": minor
---

Stop seeding configured `resources` during plugin initialization and remove the `resourceSeedMode` and `resourceSeedScope` options.

`oauthProvider()` no longer performs database queries during `init`. Configured resources are read from plugin config on each request, and rows in `oauthResource` are created only when a client is linked to the resource or an admin updates an omitted field on it. Remove `resourceSeedMode` and `resourceSeedScope` from your configuration, and update any code that expected rows to exist in `oauthResource` immediately after startup. `cachedResources` now caches stored row lookups per database adapter rather than process-wide.
