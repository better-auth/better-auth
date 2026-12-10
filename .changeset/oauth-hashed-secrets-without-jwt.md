---
"@better-auth/oauth-provider": patch
---

The OAuth provider now accepts hashed client secrets with `disableJwtPlugin: true` when `scopes` does not include `openid`. Before, it refused to start with that combination, even though such a server never signs ID tokens with the client secret.

In this mode, requests for `openid` are rejected with `invalid_scope` (at authorization, code exchange, refresh, and device authorization), `openid` is left out of default scopes, and the end-session endpoint treats an `id_token_hint` as invalid. Configurations that include `openid`, including the default scopes, still require encrypted storage without the JWT plugin.
