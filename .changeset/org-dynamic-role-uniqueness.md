---
"better-auth": patch
---

Creating or renaming a dynamic organization role concurrently no longer leaves duplicate roles with the same name, and deleting a dynamic role removes every pre-existing row for that role name without removing a concurrent re-creation.
