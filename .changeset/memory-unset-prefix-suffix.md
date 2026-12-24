---
"@better-auth/memory-adapter": patch
---

Filtering with `starts_with` or `ends_with` no longer throws on the memory adapter when a row has no value for the field. With the admin plugin, `listUsers` returned an empty list in this case.
