---
"@better-auth/sso": patch
---

With domain verification enabled, SSO sign-in by email or domain now prefers a verified provider over an unverified one, instead of failing with "Provider domain has not been verified". This includes a verified provider for a parent domain, such as `acme.com`, over an unverified provider for the exact domain, such as `eu.acme.com`. The preference applies to the exact domain match and the first page of providers, `advanced.database.defaultFindManyLimit` (100 by default).
