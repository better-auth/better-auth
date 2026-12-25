---
"better-auth": patch
---

Deleting a user no longer scans the whole `invitation` table, because the organization plugin's schema now indexes `inviterId`. Existing databases keep working without the index. To add it, run `auth generate` if you use Drizzle or Prisma, or create it by hand if you use `auth migrate`.
