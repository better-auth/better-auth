---
"@better-auth/sso": patch
---

Serve SAML service provider metadata with `Content-Type: application/samlmetadata+xml`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`.
