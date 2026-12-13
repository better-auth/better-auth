---
"better-auth": patch
---

A database schema mismatch no longer stops a Node server that uses `toNodeHandler`. Before, the first request before migrations ran ended the process with an unhandled `SchemaMismatchError`.

Until you migrate, each request to the auth handler now returns `500 Internal Server Error` with an empty body. The server log names the missing tables and columns, or `onAPIError.onError` receives the error when you set it. With `onAPIError.throw`, the handler still rejects with the error. `auth.api` calls still throw `SchemaMismatchError`.
