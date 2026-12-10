---
"better-auth": patch
---

An `http://` or `https://` wildcard pattern in `trustedOrigins` now ignores any path it contains, as it already did for the URL. `https://example.com/**` matches the `https://example.com` origin whatever the URL path, and no longer matches other hosts such as `https://example.com.other.test` or other ports. `https://*.example.com/*` now matches `https://api.example.com`.
