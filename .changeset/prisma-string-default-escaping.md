---
"auth": patch
---

`auth generate` now escapes quotes and backslashes in Prisma string default values, so a field default such as `say "hi"` no longer produces an invalid schema.
