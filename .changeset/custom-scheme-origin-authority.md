---
"better-auth": patch
---

Custom-scheme trusted origins now reject URLs with user info (`myapp://user@host`) for every pattern, including host-only wildcards such as `*.example.com`, and a path-only pattern such as `com.example.app:/oauth` no longer matches a URL that adds a host, such as `com.example.app://other.test/oauth`.
