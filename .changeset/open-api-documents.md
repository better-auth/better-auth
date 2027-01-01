---
"better-auth": patch
---

The Open API plugin now accepts a `documents` option to show your own endpoints in the reference alongside the Better Auth ones. Pass any OpenAPI 3.x document, such as an imported JSON file, or a function that returns one. When `documents` is set, Better Auth paths in the schema include the base path, such as `/api/auth/ok`.
