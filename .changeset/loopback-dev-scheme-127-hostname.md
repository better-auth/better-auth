---
"better-auth": patch
---

Dynamic base URLs no longer downgrade public hostnames that merely start with `127.` (such as `127.example.com`) to `http://`; only real loopback hosts get the `http` dev-scheme fallback.
