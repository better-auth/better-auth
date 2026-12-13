---
"better-auth": patch
---

Preserve explicitly supplied additional session field values (including falsy values and `null`) over schema defaults in `createSession`, fall back to defaults for `undefined` values, and keep generated session identity fields authoritative unless `overrideAll` is enabled.
