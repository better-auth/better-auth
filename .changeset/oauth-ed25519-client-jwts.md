---
"@better-auth/core": patch
"@better-auth/oauth-provider": patch
---

DPoP proofs, `private_key_jwt` client assertions, and client JWK registration now accept the fully specified `Ed25519` JWS algorithm (RFC 9864) by default alongside `EdDSA`. Exact algorithm matching still applies, so a JWK declaring `EdDSA` does not verify an `Ed25519` header and vice versa, and a narrowed allowlist that omits `Ed25519` continues to reject it.
