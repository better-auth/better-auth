---
"better-auth": patch
---

Require exact string equality on `providerId`, `accountId`, and owner `user.id` when resolving accounts by key so collation-insensitive databases cannot match look-alike identifiers. On databases using case- or accent-insensitive collations, identity providers that return a stored `accountId` with different casing, normalization, or trailing spaces will no longer match the existing account row.
