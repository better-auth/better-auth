---
"better-auth": patch
---

`databaseHooks` receive `null` as their context again when they run outside a request, such as in a seed script. Since 1.7.2 they received `undefined`, so a `ctx === null` check no longer matched.
