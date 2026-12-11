---
"@better-auth/sso": patch
---

SAML sign-in and Single Logout keep working on samlify 2.15, which fresh installs already resolve, and the minimum samlify version is now 2.15.1. `samlConfig.audience` aliases, custom SP metadata, Single Logout, and RSA-1.5 or 3DES encrypted assertions behave as before. `saml.algorithms` still decides which encryption algorithms are accepted, and with `onDeprecated: "reject"` a deprecated algorithm is now rejected before the SP private key is used. `saml.clockSkew` now also applies to Single Logout messages.

An assertion outside its validity window now redirects with `error=invalid_saml_response` and `SAML assertion subject confirmation or validity window is invalid`, instead of `saml_error`.
