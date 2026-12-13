---
"@better-auth/sso": patch
---

SAML sign-in now rejects assertions whose `ID` attribute is missing or empty with `invalid_saml_response` instead of logging a warning and skipping replay protection. Per SAML 2.0 Core §2.3.3, every assertion must carry an `ID` so it can be recorded against replays.
