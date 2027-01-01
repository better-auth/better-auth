---
"@better-auth/sso": patch
---

SAML `saml.algorithms` settings (`onDeprecated`, `allowedSignatureAlgorithms`, and `allowedDigestAlgorithms`) were previously ignored for XML signatures and digests in HTTP-POST responses, allowing deprecated or disallowed algorithms such as RSA-SHA1 and SHA-1 to sign users in even when rejected by policy. Better Auth now checks every `SignatureMethod` and `Reference` `DigestMethod` covering the verified `Response` and `Assertion` (including decrypted assertions in sign-then-encrypt flows), recognizes RSA-PSS with SHA-256 (`SignatureAlgorithm.RSA_SHA256_MGF1`) as secure by default unless excluded by an explicit allow-list, and preserves the default `onDeprecated: "warn"` behavior.
