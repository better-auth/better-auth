---
"better-auth": patch
---

The Open API plugin now accepts an `enabled` option. Set it to `false` to turn off both the schema endpoint and the reference page, for example in production. Direct calls to `auth.api.generateOpenAPISchema()` without a request or headers still work, so the schema can be exported during a build.
