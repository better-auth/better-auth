---
"@better-auth/mongo-adapter": patch
---

The MongoDB adapter has a new `createIndexes` option. Set it to `false` to stop the adapter from creating indexes, for example when your migrations manage them or when your application creates an adapter per request or per tenant. It defaults to `true`, so existing setups keep creating indexes as before.
