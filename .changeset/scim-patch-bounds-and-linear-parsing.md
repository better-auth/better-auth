---
"@better-auth/scim": patch
---

SCIM PATCH now limits each request to 1 MiB, 2,000 operations, 4,000 targets, and 1,024 UTF-16 code units per path or pathless attribute name by default. Oversized bodies return a SCIM `413` response, including streamed requests through `toNodeHandler`. Exceeding an operation, target, or path limit returns `400`.

SCIM processes paths and multi-valued attributes in linear time. It checks PATCH changes and Group member ownership before taking locks.

If your directory sends larger batches, adjust `patch.maxDocumentBytes`, `patch.maxOperations`, `patch.maxTargets`, or `patch.maxPathLength`. HTTP POST and PUT bodies use the larger of `maxDocumentBytes` and 1 MiB.

For HTTP User and Group writes, `options.hooks.before` runs before SCIM reads the body. If your hook needs the parsed body, use a plugin registered after `scim()` or an after hook. Direct server calls still expose the supplied body.
