---
"@better-auth/oauth-provider": patch
---

Add `assertionSigningAlgorithms` to choose the algorithms accepted on `private_key_jwt` client assertions. Discovery lists the configured algorithms, and the default list is unchanged. Registering or rotating a `private_key_jwt` key set fails when no key uses an accepted algorithm, and startup rejects a repeated or unsupported algorithm, or one the runtime cannot verify.
