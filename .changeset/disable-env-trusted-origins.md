---
"better-auth": patch
"@better-auth/core": patch
---

Add `advanced.disableEnvTrustedOrigins` to ignore the `BETTER_AUTH_TRUSTED_ORIGINS` environment variable. Your base URL (or the dynamic `allowedHosts` and `fallback` origins) and the configured `trustedOrigins` are still trusted. It defaults to `false`, so nothing changes unless you set it.
