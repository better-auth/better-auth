---
"@better-auth/sso": patch
---

SAML sign-in now rejects assertions that contain more than one `Conditions` element with `invalid_saml_response`. Previously, multiple `Conditions` elements caused timestamp window validation to be skipped because the extracted conditions were returned as an array.
