---
"@better-auth/sso": patch
---

SSO sign-in matches the `email` or `domain` lookup regardless of letter case or surrounding whitespace. An exact match on a provider's stored domain still takes precedence, verified providers still win when domain verification is enabled, and the original `email` casing is preserved for OIDC `login_hint`.
