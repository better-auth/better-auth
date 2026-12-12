---
"@better-auth/oauth-provider": minor
---

Only clients listed in a resource's new `serverClientIds` can introspect or exchange tokens issued to other clients for that resource. A client that is only linked to the resource now gets `{ "active": false }` from `/oauth2/introspect` and `invalid_request` from token exchange, while access to its own tokens is unchanged. After applying the schema, add each resource server's client ID to `serverClientIds` through the `resources` option or `adminUpdateOAuthResource`.
