---
"better-auth": patch
---

Sign-out and multi-session logout now skip secondary-storage revocation writes for unknown session tokens.

With secondary storage as the only session store, an instance with 10,000 distinct session updates already in flight returns HTTP 503 for an update to another session until capacity is available.
