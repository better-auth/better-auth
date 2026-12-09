---
"@better-auth/oauth-provider": patch
---

The OAuth provider now signs ID tokens and verifies end-session `id_token_hint` values when `disableJwtPlugin` is true and `storeClientSecret` is passed as `undefined`. Before, client authentication used the encrypted default, but ID token signing failed with a server error and every `id_token_hint` was treated as invalid.
