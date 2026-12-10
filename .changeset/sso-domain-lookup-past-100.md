---
"@better-auth/sso": patch
---

SSO sign-in by email or domain now finds providers configured with comma-separated domains or parent domains even when more than 100 SSO providers are registered. Within the first 100 providers, matching is unchanged; past them, the most specific matching domain wins, then the lowest `providerId`.
