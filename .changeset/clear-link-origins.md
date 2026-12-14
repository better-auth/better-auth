---
"better-auth": patch
---

When `NODE_ENV=production`, Better Auth now refuses to email account links if it infers a non-loopback origin from the request.

Before upgrading, set `baseURL` or `BETTER_AUTH_URL` to your public auth URL. For multiple domains, list the hosts you control in `baseURL.allowedHosts`.

If the check fails, requests for magic links, password resets, email verification, email changes, and account deletion return HTTP 500 when they need to send a link. This includes password sign-up and sign-in when they send verification emails. After OAuth sign-in, Better Auth logs the delivery failure and sign-in can still succeed.
