---
"@better-auth/core": patch
---

Refuse HTTP redirects on all social-provider profile, UserInfo, email, and profile-photo requests by switching them from `betterFetch` to `fetchRefusingRedirects` (matching the existing token, refresh, and JWKS redirect refusal policy).

If a deployment points a social provider's `userInfoEndpoint` (or other profile endpoint) at a URL that responds with a `3xx` redirect, configure the final destination URL directly.
