---
"@better-auth/sso": patch
---

Use authoritative session reads on SSO provider management, domain verification, SP-initiated SLO, and SAML ACS GET redirect routes so revoked cookie-cached sessions are rejected immediately.
