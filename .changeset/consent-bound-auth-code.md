---
"@better-auth/oauth-provider": patch
---

An authorization code can no longer be exchanged after the consent that authorized it is deleted or changed; redemption fails with `invalid_grant` instead of issuing tokens.
