---
"@better-auth/scim": patch
---

Added configurable `patch` limits (`maxDocumentBytes` default 1 MiB, `maxOperations` default 2,000, `maxTargets` default 4,000, and `maxPathLength` default 1,024) with RFC 7644 error responses. PATCH requests exceeding these defaults now return `413` or `400`, so directories sending larger batches should raise the relevant `patch` option; HTTP POST and PUT bodies use the larger of `maxDocumentBytes` and 1 MiB. Also switched PATCH path and multi-valued attribute processing to linear-pass algorithms and moved PATCH delta and Group member ownership checks ahead of lock acquisition.
