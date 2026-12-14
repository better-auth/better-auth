---
"@better-auth/sso": patch
---

SSO sign-in by email or domain can now find a provider listed under a parent domain or a comma-separated alias beyond the first page of providers.

If the first page has no usable match, Better Auth filters by the registrable domain and, when required, verification status before reading up to 1,000 candidates or `defaultFindManyLimit`, whichever is larger. Exact matches and first-page matches keep their existing priority.
