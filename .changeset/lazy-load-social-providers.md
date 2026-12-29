---
"@better-auth/core": minor
"better-auth": minor
---

Server bundles no longer load every built-in social provider at startup. When your bundler has code splitting enabled, providers you do not use stay in separate chunks that are never loaded. The `socialProviders` option is unchanged.
