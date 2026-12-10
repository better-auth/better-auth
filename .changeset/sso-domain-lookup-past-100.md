---
"@better-auth/sso": patch
---

SSO sign-in by email or domain now finds providers configured with comma-separated domains or parent domains even when more than 100 SSO providers are registered. When several providers match, the exact domain wins, then the most specific domain, then the lowest `providerId`.
