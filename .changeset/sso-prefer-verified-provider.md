---
"@better-auth/sso": patch
---

With domain verification enabled, SSO sign-in by email or domain now prefers a verified provider over an unverified provider that matches the same domain, instead of failing with "Provider domain has not been verified".
