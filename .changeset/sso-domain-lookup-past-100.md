---
"@better-auth/sso": patch
---

SSO sign-in by email or domain now finds providers configured with comma-separated domains or subdomains even when more than 100 SSO providers are registered. Previously, fallback domain matching stopped after the default adapter query limit and returned a not-found error.
