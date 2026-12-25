---
"better-auth": patch
---

Deleting a user no longer scans the whole `invitation` table, because the organization plugin's schema now indexes `inviterId`. With Drizzle or Prisma, run `auth generate` and apply the migration. `auth migrate` only creates the index together with the table, so add it by hand to an existing database.
