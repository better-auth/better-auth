---
"better-auth": patch
---

Updating or renaming a dynamic organization role by name or ID now updates every pre-existing row sharing that role name in the organization so legacy duplicate definitions cannot remain behind under the old name or drift out of sync.
