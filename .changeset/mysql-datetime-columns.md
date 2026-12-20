---
"better-auth": minor
"auth": minor
"@better-auth/drizzle-adapter": minor
---

New MySQL date columns use `DATETIME(3)` for millisecond precision and support dates beyond January 2038. Existing `TIMESTAMP` columns keep their current type. To store later dates, migrate the affected columns separately and account for the difference in time zone handling.
