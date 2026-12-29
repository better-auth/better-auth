---
"@better-auth/i18n": patch
---

The i18n plugin now uses its defaults for `detection`, `localeCookie` and `userLocaleField` when they are passed as `undefined`. Before, `detection: undefined` made every API error fail with `TypeError: opts.detection is not iterable`, and `localeCookie: undefined` turned off cookie detection.
