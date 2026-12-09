---
"@better-auth/core": patch
"@better-auth/oauth-provider": minor
"@better-auth/ciba": minor
---

Add an opt-in pinned Node.js back-channel POST transport, a `deliveryFetch` option on `oauthProvider()` and `ciba()`, and a concurrency cap for DNS lookups.

- Added `createPinnedDeliveryFetch()` in `@better-auth/oauth-provider/node` to resolve DNS once, validate all returned addresses, and pin `node:https` POST connections to the validated addresses while preserving the original hostname for `Host`, TLS SNI, and certificate verification.
- Added an optional `deliveryFetch` option to `oauthProvider()` (inherited by `ciba()` and overridable via `ciba({ deliveryFetch })`) so deployments can supply a pinned Node.js transport or an egress-proxy `fetch` for back-channel logout and CIBA ping deliveries.
- Added a 16-slot concurrency cap (`MAX_OUTSTANDING_DNS_LOOKUPS`) in `@better-auth/core` host resolution to prevent concurrent DNS lookups from saturating the shared DNS thread pool.
