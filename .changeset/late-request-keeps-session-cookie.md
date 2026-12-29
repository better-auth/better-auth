---
"better-auth": patch
---

A request sent before `/sign-out` or `/admin/stop-impersonating` that arrives after it no longer signs the browser out of the session it holds by then, such as the admin session that stopping an impersonation restores or the session of the next sign-in. Both endpoints now record the session they end as a short-lived `ended-session:` row in the verification store, and responses to a request that carries that session leave the session cookies in place. Sessions that end in other ways, such as expiry, revocation, or a ban, still clear their cookies.
