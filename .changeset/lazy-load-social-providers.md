---
"@better-auth/core": minor
"better-auth": minor
---

Bundles now load only the social providers you configure. Each built-in provider is split into its own chunk and imported when `socialProviders` lists it, so unused providers no longer add to your server bundle's startup code. The `socialProviders` option is unchanged.
