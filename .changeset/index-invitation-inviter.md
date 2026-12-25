---
"better-auth": patch
---

Deleting a user no longer scans the whole `invitation` table, because the organization plugin's schema now indexes `inviterId`. Existing databases keep working without the index. To add it with Drizzle or Prisma, run `auth generate` and apply the change with your migration tool. If you use `auth migrate`, create it by hand.
