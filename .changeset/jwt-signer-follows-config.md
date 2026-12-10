---
"better-auth": minor
---

The JWT plugin now signs unpinned tokens (ID tokens and other calls without a `signingAlgorithm` or `signingKeyId` override) with `jwks.keyPairConfig.alg` on the next signature after an algorithm change, while pinned calls continue using the algorithm or key they request.

With the built-in JWKS store, if no live key matches the configured primary algorithm, Better Auth generates and stores a new key pair for it so unpinned tokens match `keyPairConfig.alg` and OpenID Connect discovery's `id_token_signing_alg_values_supported`. Legacy RSA keys stored without an `alg` column also keep resolving to an RSA algorithm (`keyPairConfig.alg` if RSA, else the first RSA entry in `keyPairConfigs`, else `RS256`) instead of adopting a non-RSA algorithm after a switch. Keys created with `rotationInterval` keep the `expiresAt` set at creation and stay published in the JWKS until `expiresAt` plus `gracePeriod`, and keys without `expiresAt` stay published until removed, so previously issued tokens continue to verify. Deployments using a custom `adapter.getJwks` keyring still fall back to the newest live key returned by `getJwks` when none matches the configured algorithm, and only mint through `createJwk` (using `adapter.createJwk` when provided) if `getJwks` returns no live key at all.

Before upgrading, confirm that `jwks.keyPairConfig.alg` is set to the algorithm you intend to sign with, and ensure token verifiers accept that algorithm and refresh the JWKS on a new `kid`.
