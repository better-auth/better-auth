---
"@better-auth/sso": patch
---

SAML `saml.algorithms` policy now validates XML signature and digest algorithms on HTTP-POST responses, including decrypted assertions.

Previously, `onDeprecated`, `allowedSignatureAlgorithms`, and `allowedDigestAlgorithms` did not enforce policy on XML signatures and digests in POST responses because samlify's POST flow does not set `sigAlg`. The default `onDeprecated: "warn"` still accepts RSA-SHA1 and SHA-1 with a warning, so existing deployments only see rejections when they opt into `onDeprecated: "reject"` or explicit allowlists. RSA-PSS with SHA-256 (`SignatureAlgorithm.RSA_SHA256_MGF1`) is now included in the accepted signature algorithms.
