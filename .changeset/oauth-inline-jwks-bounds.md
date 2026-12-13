---
"@better-auth/oauth-provider": patch
---

Limit client key sets to 100 keys and 64 KiB of UTF-8 JSON, both for inline `jwks` and for keys fetched from `jwks_uri`. A malformed or oversized stored inline set now returns `400 invalid_client`.

Reduce oversized inline sets before upgrading. An affected client cannot authenticate to rotate its keys, and the client update endpoints ignore `jwks`. After upgrading, migrate the stored set or recreate the registration.
