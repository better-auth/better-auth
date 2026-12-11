---
"@better-auth/core": patch
---

`adapter.findMany` with `select` now omits unselected fields from returned rows and skips running field and adapter output transforms on them, matching `findOne`. Adapters that remap output keys (such as `_id` to `id`) keep selected fields matched by their output name.
