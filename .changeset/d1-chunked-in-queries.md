---
"@better-auth/core": patch
---

Session-end logout with the OAuth provider no longer fails on Cloudflare D1 when a session has 100 or more access or refresh tokens, or affects 99 or more clients. Batched `in` queries now stay within D1's limit of 100 bound parameters per statement.
