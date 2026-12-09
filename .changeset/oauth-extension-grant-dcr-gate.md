---
"@better-auth/oauth-provider": minor
"@better-auth/ciba": patch
---

Require administrative client registration for OAuth provider extension grant types unless the extension explicitly sets `allowDynamicClientRegistration: true` on its grant descriptor.

Dynamic client registration (`/oauth2/register`) and non-admin client endpoints (`/oauth2/create-client` and `/oauth2/update-client`) now reject extension grant types such as `urn:ietf:params:oauth:grant-type:token-exchange` with `400 invalid_client_metadata` by default. Administrative client endpoints (`adminCreateOAuthClient` and `adminUpdateOAuthClient`) continue to allow configuring extension grant types, and extensions that support self-service registration (such as `@better-auth/ciba`) can opt in with `{ handler, allowDynamicClientRegistration: true }`.
