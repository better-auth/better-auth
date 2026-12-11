---
"auth": patch
---

Default `trustServerCertificate` to `false` in the `init` MS SQL configuration template so TLS certificates are verified unless explicitly opted out for local development.
