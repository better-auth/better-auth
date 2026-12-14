---
"better-auth": patch
---

When `NODE_ENV=production`, Better Auth now requires a configured host for account links sent by email, except on loopback hosts. This prevents a request from directing a password reset or sign-in link to a domain outside your control.

Before upgrading, set `baseURL` or `BETTER_AUTH_URL` to your public auth URL. For multiple domains, list the hosts you control in `baseURL.allowedHosts`. Setting `trustedOrigins` alone does not set the link destination.

If Better Auth has to infer a non-loopback host, requests for magic links, password resets, email verification, email changes, and account deletion return HTTP 500 when they need to send a link. This includes password sign-up and sign-in when they send verification emails. After OAuth sign-in, Better Auth logs the delivery failure and sign-in can still succeed.
