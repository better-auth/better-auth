---
"@better-auth/sso": patch
---

A SAML response rejected at the ACS endpoint now redirects with an `error` that names the cause, such as `saml_signature_invalid`, `saml_issuer_mismatch`, `saml_assertion_expired`, or `saml_response_status_not_success`, instead of `saml_error` with `Invalid SAML response`. Causes that are not recognized still redirect with `saml_error`.
