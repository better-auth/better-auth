---
"better-auth": patch
---

Renaming a dynamic organization role now removes identical duplicate definitions of the old role name and rejects renames when duplicate definitions have conflicting permissions (`CONFLICTING_DUPLICATE_ROLE_DEFINITIONS`).
