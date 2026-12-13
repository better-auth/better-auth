---
"better-auth": patch
---

Documented that a custom JWT `adapter.createJwk` must return `privateKey` in the same form it was passed in, because the plugin signs the first token with the returned key.
