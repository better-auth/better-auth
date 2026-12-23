---
"@better-auth/sso": patch
---

SSO now reports `oidc_endpoint_redirect` when an OIDC endpoint redirects on Cloudflare Workers, Deno, or another runtime that hides the redirect status, as it already does on Node.js.
