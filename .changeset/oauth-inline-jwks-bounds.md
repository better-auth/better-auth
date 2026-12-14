---
"@better-auth/oauth-provider": patch
---

OAuth client key sets now have a limit of 100 keys and 64 KiB of UTF-8 JSON for both inline `jwks` and keys fetched from `jwks_uri`.

Before upgrading, reduce oversized inline sets using client key rotation if `allowClientKeyRotation` is enabled. Otherwise, migrate the stored key set or recreate the registration. The client update endpoints ignore `jwks`.

After upgrading, every `private_key_jwt` authentication attempt with a malformed or oversized inline key set fails with `400 invalid_client`. This also blocks client key rotation.
