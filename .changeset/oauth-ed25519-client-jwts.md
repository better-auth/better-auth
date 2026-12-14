---
"@better-auth/core": patch
"@better-auth/oauth-provider": patch
---

OAuth providers can opt in to the `Ed25519` algorithm for client assertions and DPoP proofs without changing the 1.7.30 defaults.

Include `Ed25519` in `assertionSigningAlgorithms` for `private_key_jwt` or in `dpop.signingAlgorithms` for DPoP. Each list replaces its defaults. Keep `EdDSA` for clients that use that name. A client key registered with `alg: "EdDSA"` cannot verify an `Ed25519` assertion.
