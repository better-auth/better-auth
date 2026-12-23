---
"auth": patch
---

`auth generate --cwd <dir>` without `--output` now finds the schema that already exists in `<dir>`. Previously it looked in the current directory, so an existing Prisma schema lost its own models and an existing Drizzle schema was replaced without a warning.
