---
"@better-auth/sso": patch
---

SSO sign-in prefers a usable exact match for the supplied domain, including surrounding whitespace, before trying normalized spellings. Domain verification still gives priority to verified providers found during lookup, and OIDC `login_hint` preserves the original email casing.
