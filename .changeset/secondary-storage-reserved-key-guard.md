---
"better-auth": patch
---

Session token operations on `secondaryStorage` now reject and ignore reserved internal storage keys so they cannot read, overwrite, tombstone, or delete internal storage entries.
