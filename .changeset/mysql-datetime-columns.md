---
"better-auth": patch
"@better-auth/cli": patch
"@better-auth/drizzle-adapter": patch
---

Create MySQL date columns as `datetime(3)` instead of `timestamp(3)`, so dates after 2038-01-19 can be stored. Existing `timestamp` columns stay compatible and are not migrated; alter them manually if you need dates past 2038.
