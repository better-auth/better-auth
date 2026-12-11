---
"better-auth": patch
---

Creating or renaming a dynamic organization role concurrently now cleans up or reverts the conflicting write with `ROLE_NAME_IS_ALREADY_TAKEN` so callers can retry, and deleting a dynamic role removes every pre-existing row for that role name without removing a concurrent re-creation.
