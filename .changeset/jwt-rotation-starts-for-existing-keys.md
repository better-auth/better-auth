---
"@better-auth/core": patch
"@better-auth/oauth-provider": patch
"better-auth": patch
---

With `rotationInterval` enabled, an existing key without an expiry now rotates on its next signature once it reaches the interval and the plugin can create a replacement. Keys without an expiry previously stayed in use indefinitely.

Rotation preserves a key without an expiry when an OAuth resource pins it through `signingKeyId`. Other signers move to a new key. Retired keys remain eligible for publication during the grace period, subject to the JWKS publication limits. Direct `signJWT` requests that pin a retired key can no longer sign. Custom adapters continue to manage their own keys without an expiry.
