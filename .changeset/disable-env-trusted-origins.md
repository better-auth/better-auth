---
"better-auth": patch
"@better-auth/core": patch
---

Add `advanced.disableEnvTrustedOrigins` to ignore the `BETTER_AUTH_TRUSTED_ORIGINS` environment variable, so only the configured `trustedOrigins` are trusted. It defaults to `false`, so nothing changes unless you set it.
