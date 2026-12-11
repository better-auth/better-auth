---
"better-auth": patch
---

Renaming a dynamic organization role now removes duplicate definitions with matching permissions before renaming and rejects renames when duplicates have conflicting permissions (`CONFLICTING_DUPLICATE_ROLE_DEFINITIONS`).
