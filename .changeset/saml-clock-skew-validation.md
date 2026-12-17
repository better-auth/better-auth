---
"@better-auth/sso": minor
---

`sso()` and `validateSAMLTimestamp` now require a finite, nonnegative clock skew in milliseconds. Omit `clockSkew` for the five-minute default or set it to `0` for exact timestamp checks.
