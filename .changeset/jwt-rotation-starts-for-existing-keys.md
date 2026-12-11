---
"@better-auth/core": patch
"@better-auth/oauth-provider": patch
"better-auth": patch
---

Enabling `rotationInterval` now rotates existing signing keys when the plugin can create a replacement. Keys without an expiry previously stayed in use indefinitely.

Rotation preserves a key without an expiry when an OAuth resource pins it through `signingKeyId`. Other signers move to a new key. Retired keys remain available for verification during the grace period, and direct `signJWT` requests that pin them can no longer sign. Custom adapters continue to manage their own keys without an expiry.
