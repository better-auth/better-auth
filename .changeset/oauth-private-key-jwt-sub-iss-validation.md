---
"@better-auth/oauth-provider": patch
---

Require `private_key_jwt` assertions to include both `sub` and `iss` as matching non-empty strings of at most 255 characters that match any `client_id` parameter before querying the database or client discovery, and verify that extension client-authentication strategies return a non-empty `clientId` matching any body `client_id`, returning `400 invalid_client` otherwise.
