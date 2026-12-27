---
"@better-auth/oauth-provider": minor
---

Accept RFC 9396 `authorization_details` on `client_credentials` token requests.

Configure supported types with `authorizationDetailsTypes` on `oauthProvider`, which advertises them in `authorization_details_types_supported`, validates client `authorization_details_types` metadata, and validates each requested detail before issuing approved details in the token response, JWT access tokens, and opaque token introspection. Invalid, unsupported, or unauthorized details fail with `invalid_authorization_details`.
