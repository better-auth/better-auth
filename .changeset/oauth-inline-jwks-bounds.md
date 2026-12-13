---
"@better-auth/oauth-provider": patch
---

Cap client `jwks` (both inline and fetched from `jwks_uri`) at 100 keys and 64 KiB serialized UTF-8 bytes across client registration, updates, key rotation, and assertion lookup, and return `400 invalid_client` instead of a 500 error when stored inline `jwks` JSON is malformed or over the limit. Existing clients with stored inline `jwks` exceeding 100 keys or 64 KiB will fail authentication with `400 invalid_client` until their stored key set is replaced or the client is recreated.
