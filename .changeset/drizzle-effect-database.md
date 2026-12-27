---
"@better-auth/drizzle-adapter": patch
---

The Drizzle adapter now throws a clear error when it gets one of Drizzle's Effect databases, such as `drizzle-orm/effect-postgres`. Before, it read every query as empty, so a lookup for an existing user returned `null`.
