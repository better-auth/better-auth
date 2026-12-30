---
"@better-auth/kysely-adapter": patch
---

With `advanced.database.joins` enabled, `findMany` and `findOne` no longer come back empty when `select` leaves out `id` and the join goes through a foreign key on the queried model.
