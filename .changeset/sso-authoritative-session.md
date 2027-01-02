---
"better-auth": patch
"@better-auth/sso": patch
---

Use authoritative session reads on SSO provider management, domain verification, SP-initiated SLO, and SAML ACS GET redirect routes while preserving explicitly marked outside-store sessions (such as API-key sessions).
