---
"@better-auth/mongo-adapter": patch
---

`mongodbAdapter` now accepts a `supportsJSON` option that stores `json` fields as native documents and arrays instead of JSON strings. It is off by default, and turning it on does not convert values already stored as strings.
