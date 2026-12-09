---
"@better-auth/core": patch
---

Resolve runtime mode consistently in bundled and server environments. Test mode now requires `NODE_ENV=test`, and the environment proxy returns only string values.
