---
"better-auth": patch
---

Honor `advanced.database.generateId: false` in the `testUtils` plugin: `createUser`, `createOrganization`, and `addMember` no longer invent their own IDs, so the database assigns them.
