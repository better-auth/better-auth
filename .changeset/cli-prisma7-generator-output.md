---
"auth": patch
---

`auth generate` for a new Prisma 7 project now writes an `output` path in the `prisma-client` generator block, so `prisma generate` no longer fails with "An output path is required for the `prisma-client` generator".
