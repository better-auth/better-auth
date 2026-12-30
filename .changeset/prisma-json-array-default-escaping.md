---
"auth": patch
---

`auth generate` now escapes quotes, backslashes and line breaks inside JSON array defaults in Prisma schemas, so a default such as `['say "hi"']` no longer produces an invalid schema.
