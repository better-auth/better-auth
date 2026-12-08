---
"@better-auth/oauth-provider": patch
---

A client's JWK Set can now hold keys the provider cannot use, such as ML-DSA keys next to RSA keys. The provider skips them instead of rejecting the client's registration, metadata document, or `private_key_jwt` assertions. A set with no usable key, or with any private key material, is still rejected.
