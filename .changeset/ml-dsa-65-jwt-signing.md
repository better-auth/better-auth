---
"better-auth": patch
"@better-auth/oauth-provider": patch
---

Add opt-in ML-DSA-65 JWT signing. OAuth Provider supports ML-DSA-65 resource signing and emits SHAKE256-based `at_hash` claims for ML-DSA-65 OpenID Connect ID tokens.
