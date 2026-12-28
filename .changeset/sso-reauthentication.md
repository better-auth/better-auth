---
"@better-auth/sso": patch
---

Signed-in users can confirm their identity with their SSO provider before a sensitive action, without starting a new session. Set `reauthentication` on `sso()`. OIDC and SAML providers are asked to authenticate the user again, and must report a new authentication by an account already linked to that user.
