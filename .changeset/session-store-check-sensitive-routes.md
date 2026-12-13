---
"better-auth": patch
---

When sessions are stored in a database or secondary storage, updating the user, listing sessions, unlinking an account, issuing a JWT from `/token`, and inviting an organization member now check the session in the store. A session revoked while its cookie cache is still valid gets a 401 on these routes, and updating the user no longer renews its cookies.
