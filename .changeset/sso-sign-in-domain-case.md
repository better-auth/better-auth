---
"@better-auth/sso": patch
---

SSO sign-in ignores case and surrounding whitespace when matching a stored domain. If multiple eligible providers claim the same domain, sign in with an explicit `providerId`. With domain verification enabled, only verified providers are eligible. OIDC `login_hint` preserves the supplied email casing.
