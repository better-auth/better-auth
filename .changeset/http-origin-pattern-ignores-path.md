---
"better-auth": patch
---

An `http://` or `https://` wildcard pattern in `trustedOrigins` now ignores any path it contains, as it already did for the URL. `https://example.com/**` matches only `https://example.com` and no longer matches hosts such as `https://example.com.other.test` or other ports, and `https://*.example.com/*` now matches `https://api.example.com`.
