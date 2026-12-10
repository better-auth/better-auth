---
"better-auth": minor
---

The JWT plugin now signs with `jwks.keyPairConfig.alg` on the next signature after an algorithm change instead of continuing to reuse a live key of another algorithm.

With the built-in JWKS store, if no live key matches the configured primary algorithm, Better Auth generates and stores a new key pair for it so issued tokens, including OAuth provider ID tokens, match `keyPairConfig.alg` and OpenID Connect discovery's `id_token_signing_alg_values_supported`. Existing keys remain in the JWKS until their `gracePeriod` ends (or indefinitely when they have no expiration), so previously issued tokens continue to verify. Deployments using a custom `adapter.getJwks` keyring still fall back to their newest live key without minting.

Before upgrading, confirm that `jwks.keyPairConfig.alg` is set to the algorithm you intend to sign with, and ensure token verifiers accept that algorithm and refresh the JWKS on a new `kid`.
