---
"better-auth": patch
---

Setting `rotationInterval` on a deployment that already has a signing key for an algorithm the plugin can create now rotates that key at the next signature once it is older than the interval, keeping the retired key published for the grace period. Previously, keys created without an expiry were reused indefinitely. With a custom `adapter`, keys without an expiry are not retired. Retired keys cannot sign during the grace period. Signing requests and OAuth resources that pin the old key with `signingKeyId` fail once it rotates until you update or clear the pin. If `rotationInterval` is already enabled, switch those OAuth resources to `signingAlgorithm` or clear `signingKeyId` before upgrading.
