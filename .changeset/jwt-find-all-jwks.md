---
"better-auth": patch
---

The JWKS endpoint and key lookup now return every stored signing key. Previously they used `findMany` without a limit, so a keyring larger than `advanced.database.defaultFindManyLimit` (default 100) could omit older keys.
