---
"better-auth": patch
---

`APIError`s thrown from `hooks.before` now preserve response headers accumulated before the throw (including cookies and `no-store` headers on `noStore` endpoints) while still reporting to `onAPIError.onError`.
