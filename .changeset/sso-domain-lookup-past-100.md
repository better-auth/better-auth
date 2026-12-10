---
"@better-auth/sso": patch
---

SSO sign-in by email or domain now also searches past the first page of SSO providers (`defaultFindManyLimit`, 100 by default) for providers configured with comma-separated or parent domains, using bounded queries. Within the first page, matching is unchanged; past it, the most specific matching domain wins, then the lowest `providerId`.
