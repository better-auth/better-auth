---
"@better-auth/drizzle-adapter": patch
---

Escape SQL `LIKE` wildcards with a portable `ESCAPE '!'` clause in `contains`, `starts_with`, and `ends_with` filters across both the default and relations-v2 Drizzle adapters (fixing relations-v2 queries under MySQL `NO_BACKSLASH_ESCAPES`), and reject `null`, `undefined`, objects, and arrays as pattern operands.
