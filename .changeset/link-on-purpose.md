---
"better-auth": patch
"@better-auth/core": patch
---

Signed-in users can now link a provider that does not report a verified email without also trusting it for implicit linking on sign-in. List the provider in the new `account.accountLinking.explicitLinkingProviders` option, or set it to `"all"`.
