---
"better-auth": patch
---

Organization permission checks now deduplicate stored member roles and requested actions before evaluation and reject requests exceeding role, resource, or action bounds with `400` (`TOO_MANY_MEMBER_ROLES` or `PERMISSION_CHECK_LIMIT_EXCEEDED`) before loading dynamic roles. `parseRoles` now deduplicates role lists on write, and `/organization/has-permission` handles the deprecated `permission` key and rejects prototype property names without throwing.
