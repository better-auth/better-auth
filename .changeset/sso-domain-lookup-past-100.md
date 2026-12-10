---
"@better-auth/sso": patch
---

SSO sign-in by email or domain now finds providers configured with comma-separated or parent domains when they sit past the first page of providers (`defaultFindManyLimit`, 100 by default), with one more read of up to 1,000 providers, or `defaultFindManyLimit` when it is larger. Matching on the first page is unchanged. Which provider wins among several matches past the first page may change in 1.8, which looks up normalized domains.
