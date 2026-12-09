---
"@better-auth/oauth-provider": patch
---

The OAuth provider now accepts hashed client secrets with `disableJwtPlugin: true` when `scopes` does not include `openid`. Before, it refused to start with that combination, even though such a server never signs ID tokens with the client secret.

In this mode the token endpoint issues no ID token, even to a client whose stored scopes still include `openid`, and the end-session endpoint treats an `id_token_hint` as invalid. Configurations that include `openid`, including the default scopes, still require encrypted storage without the JWT plugin.
