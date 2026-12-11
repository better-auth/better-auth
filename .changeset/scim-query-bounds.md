---
"@better-auth/scim": patch
---

Bounded SCIM `GET` query parameters (`filter` up to 4,096 characters and 10 equality expressions, `startIndex` up to 100,000, and `attributes`/`excludedAttributes` up to 128 paths, 256 characters per path, and 8,192 characters total) and validated them before reading the database, returning RFC 7644 `400` errors when exceeded.
