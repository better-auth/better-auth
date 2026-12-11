---
"@better-auth/sso": patch
---

SAML sign-in now reads `InResponseTo` from the verified bearer `SubjectConfirmationData` on the signed assertion before falling back to the outer `Response` attribute. Stripping or altering `InResponseTo` on an unsigned outer `Response` can no longer retarget a response to another pending request or bypass `InResponseTo` validation when `allowIdpInitiated` is enabled.
