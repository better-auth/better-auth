---
"@better-auth/sso": patch
---

A new server-only `auth.api.migrateSSOClientSecrets` method stores existing OIDC client secrets the way `storeClientSecret` is currently set. It encrypts plain-text secrets and re-encrypts secrets made with a retired Better Auth secret version, in pages, with a dry-run mode and a per-provider failure report, so you can turn on encryption or remove an old secret version without updating each provider.
