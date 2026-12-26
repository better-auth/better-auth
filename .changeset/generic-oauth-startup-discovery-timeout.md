---
"better-auth": patch
---

A Generic OAuth provider that accepts the discovery request but never answers no longer blocks all sign-ins at startup. Better Auth now stops waiting after 10 seconds. A provider that cannot work without discovery is skipped and retried on first use, and one with explicit endpoints keeps using them.
