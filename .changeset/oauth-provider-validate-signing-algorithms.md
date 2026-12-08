---
"@better-auth/oauth-provider": patch
---

`assertionSigningAlgorithms` now fails at startup for a repeated value or an unsupported algorithm such as `none` or `HS256`, instead of advertising it in discovery.
