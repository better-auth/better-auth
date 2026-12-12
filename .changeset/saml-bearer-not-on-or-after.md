---
"@better-auth/sso": patch
---

SAML sign-in now checks the bearer confirmation deadline and reserves each used assertion ID for the full acceptance window. Configure your IdP to send `NotOnOrAfter` on the same `SubjectConfirmationData` element as the matching `Recipient`, even when `requireTimestamps` is off.
