---
"better-auth": patch
---

Session token operations on `secondaryStorage` now ignore reserved internal metadata key prefixes so they cannot read, overwrite, tombstone, or delete internal storage entries.
