---
"@better-auth/memory-adapter": patch
---

The memory adapter no longer returns extra rows for mixed `AND`/`OR` `where` lists. Every `AND` clause must match, and if any clause uses `OR`, at least one of those must match as well.
