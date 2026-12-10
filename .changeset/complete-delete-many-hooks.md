---
"better-auth": patch
---

Database `delete.before` and `delete.after` hooks now run for every matching row during bulk deletions, even when more rows match than `defaultFindManyLimit` (or the default 100-row limit), so hooks past the limit are no longer skipped and `delete.before` vetoes still cancel the deletion.
