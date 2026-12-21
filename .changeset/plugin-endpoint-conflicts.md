---
"better-auth": patch
---

Better Auth no longer reports an endpoint path conflict when a later plugin replaces an earlier plugin's endpoint under the same key. It logs a warning instead when the replacement changes the path, the HTTP methods, or whether the endpoint is server-only.
