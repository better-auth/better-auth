---
"@better-auth/oauth-provider": patch
---

Registering or rotating keys for a `private_key_jwt` client now fails when no key works with `assertionSigningAlgorithms`, so a client can no longer save keys it cannot authenticate with.
