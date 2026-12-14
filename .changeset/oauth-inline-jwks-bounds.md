---
"@better-auth/oauth-provider": patch
---

OAuth client key sets now have a limit of 100 keys and 64 KiB of UTF-8 JSON for both inline `jwks` and keys fetched from `jwks_uri`.

Before upgrading, reduce oversized inline sets using client key rotation if `allowClientKeyRotation` is enabled. Otherwise, migrate the stored key set or recreate the registration. The client update endpoints ignore `jwks`.

After upgrading, a client with a malformed or oversized inline set receives `400 invalid_client` and cannot authenticate to rotate its keys.
