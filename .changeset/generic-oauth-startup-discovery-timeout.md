---
"better-auth": patch
---

A Generic OAuth provider that accepts the discovery request but never answers no longer blocks all sign-ins at startup. Better Auth now skips it after 10 seconds and retries it on first use.
