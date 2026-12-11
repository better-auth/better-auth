---
"@better-auth/sso": patch
---

With domain verification disabled, SSO registration and updates reject new claims to a domain another database provider already holds. Domain matching ignores case and surrounding whitespace. Sign in with an explicit `providerId` when existing eligible providers share a domain. With domain verification enabled, only verified providers are eligible. OIDC `login_hint` preserves the supplied email casing.

When upgrading, stop older provider writers, apply the schema migration, and run `auth.api.migrateSSODomainClaims` until it returns `done: true`. While any provider still needs backfilling, database domain sign-in, registration, and domain changes return 503 for all tenants. Explicit provider-ID sign-in stays available.
