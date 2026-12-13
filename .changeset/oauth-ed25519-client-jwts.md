---
"@better-auth/core": patch
"@better-auth/oauth-provider": patch
---

DPoP proofs, `private_key_jwt` client assertions, and client JWK registration now accept the fully specified `Ed25519` JWS algorithm (RFC 9864) by default alongside `EdDSA`. A configured allowlist that omits `Ed25519` still rejects it, and a registered client JWK that declares `EdDSA` does not verify an `Ed25519` assertion. Discovery metadata advertises `Ed25519`, and client assertions Better Auth signs accept it; they still default to `RS256`.
