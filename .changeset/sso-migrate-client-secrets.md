---
"@better-auth/sso": patch
---

A new server-only `auth.api.migrateSSOClientSecrets` method stores existing OIDC client secrets the way `storeClientSecret` is currently set. It works in pages and reports each provider it could not migrate, so you can turn on encryption without updating each provider.
