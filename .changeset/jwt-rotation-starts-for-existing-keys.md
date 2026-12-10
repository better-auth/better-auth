---
"better-auth": patch
---

Enabling `rotationInterval` on a deployment that already has a signing key for an algorithm the plugin can create now rotates that key at the next signature once it is older than the interval, keeping the retired key published for the grace period. Previously, keys created without an expiration date were reused indefinitely. With a custom `adapter`, keys without an expiration date are not retired. If an OAuth resource pins the old key with `signingKeyId`, pin it to the new key after rotation.
