---
"@better-auth/sso": patch
---

SAML sign-in now rejects an assertion once its bearer `SubjectConfirmationData` `NotOnOrAfter` has passed, and keeps each used assertion ID for as long as the assertion could be accepted: until that `NotOnOrAfter`, or the `Conditions` `NotOnOrAfter` when that is earlier, plus `clockSkew`. Before, that `NotOnOrAfter` was never checked, and when the assertion's `Conditions` had no `NotOnOrAfter`, the used-assertion record expired after 15 minutes. With IdP-initiated sign-in allowed, the same assertion could then be accepted again.

The SAML Web Browser SSO profile requires `NotOnOrAfter` on bearer `SubjectConfirmationData`, so a response without it now fails with `invalid_saml_response` and `SAML bearer SubjectConfirmationData is missing NotOnOrAfter`. If an IdP omits it, configure the IdP to send it.
