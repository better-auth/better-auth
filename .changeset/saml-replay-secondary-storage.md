---
"@better-auth/sso": patch
---

SAML sign-in now works when `secondaryStorage` holds verification values. Before, assertion replay protection needed `verification.storeInDatabase: true`, and every SAML sign-in failed without it. Used assertion IDs are now recorded in secondary storage in that setup.
