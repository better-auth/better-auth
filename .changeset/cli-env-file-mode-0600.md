---
"auth": patch
---

Create new `.env` files during `init` exclusively with `0600` permissions on POSIX systems so generated secrets are not created world-readable.
