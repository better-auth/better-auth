---
"@better-auth/oauth-provider": minor
"@better-auth/cimd": patch
---

OpenID Connect clients can choose the algorithm that signs their ID tokens and back-channel logout tokens with `id_token_signed_response_alg`. The value must be one of the algorithms in `id_token_signing_alg_values_supported`: the JWT plugin's primary algorithm or one listed in `jwks.keyPairConfigs`. Clients that omit it keep the primary signing key. Run `npx auth@latest migrate`, or `npx auth@latest generate` for an ORM, to add the optional `idTokenSignedResponseAlg` column to `oauthClient`.
